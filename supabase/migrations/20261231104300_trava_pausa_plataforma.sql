-- Trava da plataforma na pausa de canal (dispatch_pause_state).
--
-- Incidente 2026-12-15: a betgreen estava pausada por ordem do dono da
-- plataforma (problema na rota de SMS) e um admin da casa retirou a pausa
-- pelo botão "Retomar disparos" do aviso (providers-paused-banner →
-- setDispatchPause, sessão do usuário, permitido pela RLS), sem auditoria.
--
--   1. locked_by_platform: pausa colocada pela plataforma (super admin, ou
--      script/serviço que marca a trava). Usuário da casa NÃO retira nem
--      apaga uma pausa travada, por nenhum caminho (gatilho BEFORE). Super
--      admin e service_role/conexão direta continuam podendo.
--      - Super admin pausando pela própria sessão: a pausa já nasce travada.
--      - Pausas automáticas do sistema (service_role, sem a marca) e pausas
--        feitas pela própria casa seguem como hoje: a casa pode retomar.
--      - Retomou (paused = false): a trava cai junto.
--   2. dispatch_pause_history: cada pausa/retomada/troca de trava, com quem
--      (auth.uid(), papel do JWT) e quando. Escrita só pelo gatilho; leitura
--      só do super admin.
--   3. Marca como travadas as pausas atuais feitas a pedido do dono
--      (motivos "pedido do usuário" / "até segunda ordem").
--
-- Aditiva. Rollback:
--   DROP TRIGGER dispatch_pause_state_platform_lock ON public.dispatch_pause_state;
--   DROP TRIGGER dispatch_pause_state_platform_lock_delete ON public.dispatch_pause_state;
--   DROP TRIGGER dispatch_pause_state_history ON public.dispatch_pause_state;
--   DROP FUNCTION public.dispatch_pause_state_enforce_lock();
--   DROP FUNCTION public.dispatch_pause_state_log_history();
--   DROP TABLE public.dispatch_pause_history;
--   ALTER TABLE public.dispatch_pause_state DROP COLUMN locked_by_platform;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.dispatch_pause_state
  ADD COLUMN IF NOT EXISTS locked_by_platform boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.dispatch_pause_state.locked_by_platform IS
  'Pausa colocada pela plataforma (super admin / ordem do dono). Usuário da casa não retira nem apaga; cai sozinha quando paused volta a false.';

-- 1. Trava -------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.dispatch_pause_state_enforce_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_house_user boolean;
BEGIN
  -- Sessão de um usuário que não é super admin = usuário da casa.
  -- service_role / conexão direta (auth.uid() nulo) = plataforma.
  v_house_user := v_uid IS NOT NULL AND NOT coalesce(public.is_super_admin(v_uid), false);

  IF TG_OP = 'DELETE' THEN
    IF v_house_user AND OLD.locked_by_platform AND OLD.paused THEN
      RAISE EXCEPTION 'PAUSA_TRAVADA_PLATAFORMA: esta pausa foi feita pela BetLeads e só a BetLeads pode retomar.'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF v_house_user THEN
    IF TG_OP = 'UPDATE' AND OLD.paused AND OLD.locked_by_platform AND NOT NEW.paused THEN
      RAISE EXCEPTION 'PAUSA_TRAVADA_PLATAFORMA: esta pausa foi feita pela BetLeads e só a BetLeads pode retomar.'
        USING ERRCODE = '42501';
    END IF;
    -- A casa nunca liga nem desliga a trava.
    NEW.locked_by_platform := CASE WHEN TG_OP = 'UPDATE' THEN OLD.locked_by_platform ELSE false END;
  ELSIF v_uid IS NOT NULL AND NEW.paused
        AND (TG_OP = 'INSERT' OR NOT OLD.paused) THEN
    -- Super admin pausando pela própria sessão: pausa da plataforma.
    NEW.locked_by_platform := true;
  END IF;

  IF NOT NEW.paused THEN
    NEW.locked_by_platform := false;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dispatch_pause_state_platform_lock ON public.dispatch_pause_state;
CREATE TRIGGER dispatch_pause_state_platform_lock
  BEFORE INSERT OR UPDATE ON public.dispatch_pause_state
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_pause_state_enforce_lock();

DROP TRIGGER IF EXISTS dispatch_pause_state_platform_lock_delete ON public.dispatch_pause_state;
CREATE TRIGGER dispatch_pause_state_platform_lock_delete
  BEFORE DELETE ON public.dispatch_pause_state
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_pause_state_enforce_lock();

REVOKE ALL ON FUNCTION public.dispatch_pause_state_enforce_lock() FROM PUBLIC, anon, authenticated;

-- 2. Histórico ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.dispatch_pause_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  channel text NOT NULL,
  old_paused boolean,
  new_paused boolean,
  old_locked boolean,
  new_locked boolean,
  reason text,
  actor_user_id uuid,
  actor_role text,
  changed_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.dispatch_pause_history IS
  'Cada pausa/retomada de canal (dispatch_pause_state): quem (auth.uid() e papel do JWT; nulo = serviço/conexão direta), quando, de/para. Escrita só pelo gatilho.';

CREATE INDEX IF NOT EXISTS dispatch_pause_history_tenant_idx
  ON public.dispatch_pause_history (tenant_id, channel, changed_at DESC);

CREATE OR REPLACE FUNCTION public.dispatch_pause_state_log_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text := nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.dispatch_pause_history
      (tenant_id, channel, old_paused, new_paused, old_locked, new_locked, reason, actor_user_id, actor_role)
    VALUES (OLD.tenant_id, OLD.channel, OLD.paused, NULL, OLD.locked_by_platform, NULL, OLD.reason, auth.uid(), v_role);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.paused IS NOT DISTINCT FROM OLD.paused
     AND NEW.locked_by_platform IS NOT DISTINCT FROM OLD.locked_by_platform
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason THEN
    RETURN NEW;
  END IF;
  INSERT INTO public.dispatch_pause_history
    (tenant_id, channel, old_paused, new_paused, old_locked, new_locked, reason, actor_user_id, actor_role)
  VALUES (
    NEW.tenant_id, NEW.channel,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.paused END, NEW.paused,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.locked_by_platform END, NEW.locked_by_platform,
    NEW.reason, auth.uid(), v_role
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dispatch_pause_state_history ON public.dispatch_pause_state;
CREATE TRIGGER dispatch_pause_state_history
  AFTER INSERT OR UPDATE OR DELETE ON public.dispatch_pause_state
  FOR EACH ROW EXECUTE FUNCTION public.dispatch_pause_state_log_history();

REVOKE ALL ON FUNCTION public.dispatch_pause_state_log_history() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.dispatch_pause_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.dispatch_pause_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.dispatch_pause_history TO authenticated;
GRANT SELECT, INSERT ON TABLE public.dispatch_pause_history TO service_role;

DROP POLICY IF EXISTS dispatch_pause_history_super_admin_select ON public.dispatch_pause_history;
CREATE POLICY dispatch_pause_history_super_admin_select
  ON public.dispatch_pause_history
  AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_super_admin()));

-- 3. Pausas atuais feitas a pedido do dono ----------------------------------

UPDATE public.dispatch_pause_state
SET locked_by_platform = true
WHERE paused
  AND NOT locked_by_platform
  AND (reason ILIKE '%pedido do usuário%' OR reason ILIKE '%até segunda ordem%');

NOTIFY pgrst, 'reload schema';
