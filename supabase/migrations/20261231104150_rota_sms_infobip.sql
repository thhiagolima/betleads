-- Rota de SMS da plataforma: Short Brasil -> Infobip, escolhida pelo super
-- admin em Admin › Canais › Rota de SMS (src/lib/sms-route-admin.server.ts).
--
--   1. A conta env da Infobip (00000000-0000-4000-a000-00000000a002) nasceu
--      com channels ['email','voice'] (20261108100000), e o gatilho
--      platform_channel_defaults_check recusa uma padrão que não atende o
--      canal. Passa a atender 'sms' também (idempotente). Nenhuma casa muda
--      de rota por isto: a padrão de SMS continua a que está em
--      platform_channel_defaults até o super admin trocar.
--   2. platform_channel_default_history: cada troca de padrão de canal
--      (quem, quando, de qual conta para qual), escrita por um gatilho AFTER
--      em platform_channel_defaults. Só leitura para o super admin; nenhum
--      cliente escreve.
--
-- Aditiva. Rollback:
--   DROP TRIGGER platform_channel_defaults_history ON public.platform_channel_defaults;
--   DROP FUNCTION public.platform_channel_defaults_log_history();
--   DROP TABLE public.platform_channel_default_history;
--   UPDATE public.provider_accounts SET channels = array_remove(channels, 'sms')
--     WHERE id = '00000000-0000-4000-a000-00000000a002'
--       AND NOT EXISTS (SELECT 1 FROM public.platform_channel_defaults
--                       WHERE channel = 'sms'
--                         AND provider_account_id = '00000000-0000-4000-a000-00000000a002');

SET LOCAL lock_timeout = '5s';

-- 1. Conta env da Infobip atende SMS.
UPDATE public.provider_accounts
SET channels = array_append(channels, 'sms')
WHERE id = '00000000-0000-4000-a000-00000000a002'
  AND NOT ('sms' = ANY (channels));

-- 2. Histórico das trocas de padrão.
CREATE TABLE IF NOT EXISTS public.platform_channel_default_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel text NOT NULL,
  old_provider_account_id uuid,
  new_provider_account_id uuid,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.platform_channel_default_history IS
  'Cada troca da conta padrão de um canal (platform_channel_defaults): de qual conta, para qual, por quem e quando. Escrita só pelo gatilho.';

CREATE INDEX IF NOT EXISTS platform_channel_default_history_channel_idx
  ON public.platform_channel_default_history (channel, changed_at DESC);

CREATE OR REPLACE FUNCTION public.platform_channel_defaults_log_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.platform_channel_default_history
      (channel, old_provider_account_id, new_provider_account_id, changed_by)
    VALUES (NEW.channel, NULL, NEW.provider_account_id, NEW.updated_by);
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.provider_account_id IS DISTINCT FROM OLD.provider_account_id THEN
      INSERT INTO public.platform_channel_default_history
        (channel, old_provider_account_id, new_provider_account_id, changed_by)
      VALUES (NEW.channel, OLD.provider_account_id, NEW.provider_account_id, NEW.updated_by);
    END IF;
    RETURN NEW;
  ELSE
    INSERT INTO public.platform_channel_default_history
      (channel, old_provider_account_id, new_provider_account_id, changed_by)
    VALUES (OLD.channel, OLD.provider_account_id, NULL, NULL);
    RETURN OLD;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS platform_channel_defaults_history ON public.platform_channel_defaults;
CREATE TRIGGER platform_channel_defaults_history
  AFTER INSERT OR UPDATE OR DELETE ON public.platform_channel_defaults
  FOR EACH ROW EXECUTE FUNCTION public.platform_channel_defaults_log_history();

ALTER TABLE public.platform_channel_default_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_channel_default_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.platform_channel_default_history TO authenticated;
GRANT SELECT, INSERT ON TABLE public.platform_channel_default_history TO service_role;

DROP POLICY IF EXISTS platform_channel_default_history_super_admin_select
  ON public.platform_channel_default_history;
CREATE POLICY platform_channel_default_history_super_admin_select
  ON public.platform_channel_default_history
  AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_super_admin()));

REVOKE ALL ON FUNCTION public.platform_channel_defaults_log_history() FROM PUBLIC, anon, authenticated;
