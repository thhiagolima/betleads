-- Aplicar uma revisão que encurta a jornada estourava o limite de 8 s da API
-- ("Não foi possível aplicar a revisão na jornada"): apagar as etapas que
-- sobravam na original dispara ON DELETE SET NULL em journey_step_executions
-- e link_dispatches. Na betgreen ("Cadastrou e não depositou", 14 → 11
-- etapas) eram ~58 mil execuções + ~22 mil disparos de link para reescrever.
-- Agora nenhuma etapa da original é apagada: a etapa na mesma posição é
-- atualizada no lugar (inclusive o tipo) e as posições que a revisão não tem
-- ficam desativadas. Para o motor isso é igual a apagar (etapa ausente ou
-- desativada conclui a inscrição) e o editor já esconde etapas desativadas.

begin;

create or replace function public.promote_journey_revision(
  p_tenant_id uuid,
  p_revision_id uuid,
  p_actor_user_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.journeys%rowtype;
  o public.journeys%rowtype;
  v_steps jsonb;
  v_step jsonb;
begin
  select * into r from public.journeys
  where id = p_revision_id and tenant_id = p_tenant_id for update;
  if not found then raise exception 'Jornada não encontrada.'; end if;
  if r.revision_of is null or r.status <> 'draft' then return r.id; end if;

  select * into o from public.journeys
  where id = r.revision_of and tenant_id = p_tenant_id for update;
  if not found then return r.id; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'position', position, 'step_type', step_type, 'label', label,
    'config', config, 'is_enabled', is_enabled) order by position), '[]'::jsonb)
  into v_steps
  from public.journey_steps where journey_id = r.id;

  -- O rascunho é arquivado (apagar custaria varrer tabelas grandes sem
  -- índice nas FKs). O nome muda antes do update da original para o nome,
  -- único por casa, ficar livre.
  update public.journeys set
    status = 'archived',
    archived_at = now(),
    name = left(concat(r.name, ' · aplicada ', to_char(now() at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI')), 120)
  where id = r.id;

  update public.journeys set
    name = regexp_replace(r.name, ' · revisão v[0-9]+$', ''),
    description = r.description,
    trigger_type = r.trigger_type,
    trigger_config = r.trigger_config,
    entry_rules = r.entry_rules,
    exit_rules = r.exit_rules,
    daily_limit = r.daily_limit,
    cooldown_hours = r.cooldown_hours,
    conflict_family = r.conflict_family,
    journey_priority = r.journey_priority,
    conflict_policy = r.conflict_policy,
    ends_at = r.ends_at,
    holdout_percent = r.holdout_percent,
    version = greatest(o.version + 1, r.version)
  where id = o.id;

  -- Nenhuma etapa da original é apagada (apagar reescreve as execuções e os
  -- disparos de link dela e estoura o limite da API). A etapa na mesma posição
  -- é atualizada no lugar, inclusive o tipo; posições que a revisão não tem
  -- ficam desativadas.
  update public.journey_steps stored set is_enabled = false
  where stored.journey_id = o.id
    and stored.is_enabled
    and not exists (
      select 1 from jsonb_array_elements(v_steps) rev
      where (rev->>'position')::integer = stored.position
    );
  for v_step in select value from jsonb_array_elements(v_steps) loop
    update public.journey_steps set
      step_type = (v_step->>'step_type')::public.journey_step_type,
      label = v_step->>'label',
      config = coalesce(v_step->'config', '{}'::jsonb),
      is_enabled = coalesce((v_step->>'is_enabled')::boolean, true)
    where journey_id = o.id and position = (v_step->>'position')::integer;
    if not found then
      insert into public.journey_steps (tenant_id, journey_id, position, step_type, label, config, is_enabled)
      values (p_tenant_id, o.id, (v_step->>'position')::integer,
        (v_step->>'step_type')::public.journey_step_type, v_step->>'label',
        coalesce(v_step->'config', '{}'::jsonb), coalesce((v_step->>'is_enabled')::boolean, true));
    end if;
  end loop;

  insert into public.journey_events (tenant_id, journey_id, event_type, detail, actor_user_id)
  values (p_tenant_id, o.id, 'revision_applied',
    jsonb_build_object('from_version', o.version, 'revision_version', r.version), p_actor_user_id);
  return o.id;
end;
$$;

REVOKE ALL ON FUNCTION public.promote_journey_revision(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.promote_journey_revision(uuid, uuid, uuid) TO service_role;

commit;
