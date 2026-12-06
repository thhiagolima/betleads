-- Recadastro após troca de plataforma da casa: une a conta nova à antiga.
--
-- A PixReals trocou de plataforma em 2026-12-01: os jogadores antigos (ID
-- UUID) voltaram com ID numérico novo, e o CRM passou a ver duas pessoas. Os
-- SMS iam para a conta antiga, o depósito chegava na nova, e o clique nunca
-- era creditado (docs: memória pixreals-troca-plataforma-1201). Em 2026-12-06
-- 2.585 pares foram unidos à mão; esta migração faz o mesmo no webhook.
--
--   * tenants.recadastro_legacy_id_pattern: regex do ID da plataforma antiga.
--     Nulo (padrão) = desligado. Só a PixReals liga.
--   * merge_player_into(tenant, from, into, rule): move tudo da conta `from`
--     para `into`, completa os dados de `into`, dá a ela o ID externo de
--     `from` (os próximos webhooks já caem nela) e apaga `from`. Grava a foto
--     da conta apagada em player_merges.
--   * merge_recadastro(tenant, player, cpf, telefone, nome): se a conta é da
--     plataforma nova e há UMA conta antiga com o mesmo CPF (ou mesmo
--     telefone e primeiro nome, quando a antiga não tem CPF), une e devolve o
--     id da conta antiga. Sem par ou com mais de um: não faz nada.
--
-- Por que não unir sempre por CPF: duas contas com o mesmo CPF na mesma
-- plataforma são multi-conta (fraude), não recadastro. Só a conta antiga,
-- pelo padrão de ID, pode receber a nova.

alter table public.tenants
  add column if not exists recadastro_legacy_id_pattern text;

comment on column public.tenants.recadastro_legacy_id_pattern is
  'Regex (case-insensitive) do player_external_id da plataforma antiga. Preenchido = conta nova com o mesmo CPF/telefone de uma antiga é unida a ela no webhook.';

create table if not exists public.player_merges (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  kept_player_id uuid not null,
  removed_player_id uuid not null,
  removed_external_id text,
  kept_previous_external_id text,
  match_rule text not null,
  removed_snapshot jsonb not null,
  kept_snapshot jsonb not null,
  moved jsonb not null default '{}'::jsonb,
  merged_at timestamptz not null default now()
);

create index if not exists player_merges_tenant_kept_idx
  on public.player_merges (tenant_id, kept_player_id);

alter table public.player_merges enable row level security;
revoke all on table public.player_merges from public, anon, authenticated;

create or replace function public.merge_player_into(
  _tenant uuid,
  _from uuid,
  _into uuid,
  _rule text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from public.players;
  v_into public.players;
  v_moved jsonb := '{}'::jsonb;
  v_rows integer;
  v_ref record;
  v_conflict record;
begin
  if _from = _into then
    raise exception 'merge_player_into: same player';
  end if;

  -- Lock both rows in a fixed order so two merges cannot deadlock.
  perform 1 from public.players
   where id in (_from, _into) and tenant_id = _tenant
   order by id for update;
  select * into v_from from public.players where id = _from and tenant_id = _tenant;
  select * into v_into from public.players where id = _into and tenant_id = _tenant;
  if v_from.id is null or v_into.id is null then
    raise exception 'merge_player_into: player not found in tenant';
  end if;

  -- Rows whose unique key would collide once moved: the kept player's row
  -- wins, the removed player's row goes (it is in removed_snapshot only as
  -- the player; these are derived/marker rows).
  for v_conflict in
    select * from (values
      ('player_attributions', 't.tenant_id = x.tenant_id and t.event_type = x.event_type'),
      ('expert_lead_claims', 't.tenant_id = x.tenant_id'),
      ('journey_dead_leads', 't.tenant_id = x.tenant_id'),
      ('crm_influenced_players_daily', 't.tenant_id = x.tenant_id and t.metric_date = x.metric_date'),
      ('precall_leads', 't.campaign_id = x.campaign_id'),
      ('sms_flow_leads', 't.flow_id = x.flow_id'),
      ('site_popup_audience_members', 't.popup_id = x.popup_id and t.generation = x.generation'),
      ('whatsapp_external_events', 't.tenant_id = x.tenant_id and t.trigger_type = x.trigger_type and not t.is_test and not x.is_test'),
      ('cashback_payments', 't.tenant_id = x.tenant_id and t.cashback_amount = x.cashback_amount and t.paid_at = x.paid_at and coalesce(t.campaign, '''') = coalesce(x.campaign, '''')')
    ) c(tbl, cond)
  loop
    if to_regclass('public.' || v_conflict.tbl) is not null then
      execute format(
        'delete from public.%I t where t.player_id = $1 and exists (select 1 from public.%I x where x.player_id = $2 and %s)',
        v_conflict.tbl, v_conflict.tbl, v_conflict.cond)
      using _from, _into;
    end if;
  end loop;

  -- Same journey and entry key on both: keep both enrollments, rename the
  -- removed player's key.
  update public.journey_enrollments t
     set entry_key = t.entry_key || ':unif:' || left(t.id::text, 8)
   where t.player_id = _from
     and exists (select 1 from public.journey_enrollments x
                 where x.player_id = _into and x.journey_id = t.journey_id and x.entry_key = t.entry_key);

  for v_ref in
    select * from (values
      ('deposits', 'player_id'), ('withdrawals', 'player_id'), ('events', 'player_id'),
      ('sessions', 'player_id'), ('email_flow_leads', 'player_id'), ('email_flow_logs', 'player_id'),
      ('sms_flow_leads', 'player_id'), ('precall_leads', 'player_id'), ('cashback_payments', 'player_id'),
      ('whatsapp_external_events', 'player_id'), ('player_attributions', 'player_id'),
      ('journey_enrollments', 'player_id'), ('link_dispatches', 'recipient_player_id'),
      ('conversion_attributions', 'player_id'), ('conversion_experiment_assignments', 'player_id'),
      ('expert_links', 'player_id'), ('expert_lead_contacts', 'player_id'),
      ('expert_lead_followups', 'player_id'), ('expert_lead_claims', 'player_id'),
      ('expert_deposit_credits', 'player_id'), ('journey_dead_leads', 'player_id'),
      ('push_subscriptions', 'player_id'), ('call_flow_history', 'player_id'),
      ('call_flow_progress', 'player_id'), ('crm_influenced_players_daily', 'player_id'),
      ('email_send_logs', 'player_id'), ('flow_leads', 'player_id'), ('flow_logs', 'player_id'),
      ('journey_level_outbox', 'player_id'), ('lead_alerts', 'player_id'),
      ('lead_followups', 'player_id'), ('lead_whatsapp_assignments', 'player_id'),
      ('site_popup_audience_members', 'player_id'), ('sms_send_logs', 'player_id'),
      ('voice_dtmf_responses', 'player_id'), ('webpush_send_logs', 'player_id')
    ) r(tbl, col)
  loop
    if to_regclass('public.' || v_ref.tbl) is not null then
      execute format('update public.%I set %I = $1 where %I = $2', v_ref.tbl, v_ref.col, v_ref.col)
      using _into, _from;
      get diagnostics v_rows = row_count;
      if v_rows > 0 then
        v_moved := v_moved || jsonb_build_object(v_ref.tbl, v_rows);
      end if;
    end if;
  end loop;

  -- The removed account gives up its external id first (unique per tenant).
  update public.players set player_external_id = null where id = _from;

  -- Contact and wallet come from the new platform; history and first touch
  -- (origin, affiliate, UTM) stay with the old account.
  update public.players o set
    nome = coalesce(nullif(trim(v_from.nome), ''), o.nome),
    email = coalesce(nullif(v_from.email, ''), o.email),
    telefone = coalesce(nullif(v_from.telefone, ''), o.telefone),
    cpf = coalesce(nullif(v_from.cpf, ''), o.cpf),
    data_nascimento = coalesce(v_from.data_nascimento, o.data_nascimento),
    pais = coalesce(o.pais, v_from.pais),
    verificado = coalesce(v_from.verificado, o.verificado),
    status = coalesce(v_from.status, o.status),
    total_depositado = coalesce(o.total_depositado, 0) + coalesce(v_from.total_depositado, 0),
    total_sacado = coalesce(o.total_sacado, 0) + coalesce(v_from.total_sacado, 0),
    total_apostado = coalesce(o.total_apostado, 0) + coalesce(v_from.total_apostado, 0),
    total_cashback_paid = coalesce(o.total_cashback_paid, 0) + coalesce(v_from.total_cashback_paid, 0),
    ultimo_login = greatest(o.ultimo_login, v_from.ultimo_login),
    ultimo_jogo = greatest(o.ultimo_jogo, v_from.ultimo_jogo),
    ultimo_deposito = greatest(o.ultimo_deposito, v_from.ultimo_deposito),
    ultimo_saque = greatest(o.ultimo_saque, v_from.ultimo_saque),
    ftd_em = least(o.ftd_em, v_from.ftd_em),
    -- The new account's deposits come after the old ones.
    segundo_deposito_em = case
      when o.ftd_em is null then v_from.segundo_deposito_em
      when o.segundo_deposito_em is not null then o.segundo_deposito_em
      else v_from.ftd_em end,
    terceiro_deposito_em = case
      when o.ftd_em is null then v_from.terceiro_deposito_em
      when o.terceiro_deposito_em is not null then o.terceiro_deposito_em
      when o.segundo_deposito_em is not null then v_from.ftd_em
      else v_from.segundo_deposito_em end,
    tags = (select array(select distinct unnest(coalesce(o.tags, '{}') || coalesce(v_from.tags, '{}')))),
    risco = coalesce(o.risco, v_from.risco),
    vip = coalesce(o.vip, false) or coalesce(v_from.vip, false),
    saldo_carteira = coalesce(v_from.saldo_carteira, o.saldo_carteira),
    saldo_bloqueado = coalesce(v_from.saldo_bloqueado, o.saldo_bloqueado),
    saldo_bonus = coalesce(v_from.saldo_bonus, o.saldo_bonus),
    affiliate_id = coalesce(o.affiliate_id, v_from.affiliate_id),
    expert = coalesce(o.expert, v_from.expert),
    origem = coalesce(o.origem, v_from.origem),
    referral_code = coalesce(o.referral_code, v_from.referral_code),
    utm_source = coalesce(o.utm_source, v_from.utm_source),
    utm_medium = coalesce(o.utm_medium, v_from.utm_medium),
    utm_campaign = coalesce(o.utm_campaign, v_from.utm_campaign),
    utm_content = coalesce(o.utm_content, v_from.utm_content),
    utm_term = coalesce(o.utm_term, v_from.utm_term),
    utm_id = coalesce(o.utm_id, v_from.utm_id),
    bl_click_id = case when o.bl_click_id is null then v_from.bl_click_id else o.bl_click_id end,
    bl_click_captured_at = case when o.bl_click_id is null then v_from.bl_click_captured_at else o.bl_click_captured_at end,
    last_cashback_paid_at = greatest(o.last_cashback_paid_at, v_from.last_cashback_paid_at),
    last_cashback_amount = case
      when v_from.last_cashback_paid_at is not null
       and (o.last_cashback_paid_at is null or v_from.last_cashback_paid_at > o.last_cashback_paid_at)
      then v_from.last_cashback_amount else o.last_cashback_amount end,
    last_cashback_sms_template_sent = coalesce(v_from.last_cashback_sms_template_sent, o.last_cashback_sms_template_sent),
    player_external_id = v_from.player_external_id,
    updated_at = now()
  where o.id = _into;

  -- Summing the totals fires the level trigger; the merge is not a deposit,
  -- so its level change must not send a level SMS.
  if to_regclass('public.journey_level_outbox') is not null then
    update public.journey_level_outbox
       set processed_at = now(), result = 'same_level'
     where player_id = _into and processed_at is null and created_at >= now();
  end if;

  insert into public.player_merges (
    tenant_id, kept_player_id, removed_player_id, removed_external_id,
    kept_previous_external_id, match_rule, removed_snapshot, kept_snapshot, moved)
  values (
    _tenant, _into, _from, v_from.player_external_id,
    v_into.player_external_id, _rule, to_jsonb(v_from), to_jsonb(v_into), v_moved);

  delete from public.players where id = _from;

  return v_moved;
end;
$$;

create or replace function public.merge_recadastro(
  _tenant uuid,
  _player uuid,
  _cpf text default null,
  _telefone text default null,
  _nome text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pattern text;
  v_player public.players;
  v_cpf text;
  v_tel text;
  v_first text;
  v_match uuid;
  v_rule text;
  v_count integer;
begin
  select recadastro_legacy_id_pattern into v_pattern from public.tenants where id = _tenant;
  if v_pattern is null or v_pattern = '' then
    return null;
  end if;

  select * into v_player from public.players where id = _player and tenant_id = _tenant;
  if v_player.id is null
     or v_player.player_external_id is null
     or v_player.player_external_id ~* v_pattern then
    return null;
  end if;

  v_cpf := regexp_replace(coalesce(nullif(_cpf, ''), v_player.cpf, ''), '\D', '', 'g');
  v_tel := right(regexp_replace(coalesce(nullif(_telefone, ''), v_player.telefone, ''), '\D', '', 'g'), 9);
  v_first := lower(split_part(trim(coalesce(nullif(_nome, ''), v_player.nome, '')), ' ', 1));
  if v_first = 'novo' then
    v_first := '';
  end if;

  if length(v_cpf) = 11 then
    select count(*), min(o.id::text)::uuid into v_count, v_match
      from public.players o
     where o.tenant_id = _tenant and o.id <> _player
       and o.player_external_id ~* v_pattern
       and regexp_replace(coalesce(o.cpf, ''), '\D', '', 'g') = v_cpf;
    if v_count = 1 then
      v_rule := 'cpf';
    elsif v_count > 1 then
      return null;
    end if;
  end if;

  -- Phone alone is weak (shared phones, fraud rings): only with the same
  -- first name and an old account that has no CPF to contradict it.
  if v_rule is null and length(v_tel) = 9 and length(v_first) >= 2 then
    select count(*), min(o.id::text)::uuid into v_count, v_match
      from public.players o
     where o.tenant_id = _tenant and o.id <> _player
       and o.player_external_id ~* v_pattern
       and right(regexp_replace(coalesce(o.telefone, ''), '\D', '', 'g'), 9) = v_tel;
    if v_count <> 1 then
      return null;
    end if;
    if exists (
      select 1 from public.players o
       where o.id = v_match
         and length(regexp_replace(coalesce(o.cpf, ''), '\D', '', 'g')) <> 11
         and lower(split_part(trim(coalesce(o.nome, '')), ' ', 1)) = v_first
    ) then
      v_rule := 'telefone_nome';
    else
      return null;
    end if;
  end if;

  if v_rule is null then
    return null;
  end if;

  perform public.merge_player_into(_tenant, _player, v_match, v_rule);
  return v_match;
end;
$$;

revoke all on function public.merge_player_into(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.merge_player_into(uuid, uuid, uuid, text) to service_role;
revoke all on function public.merge_recadastro(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.merge_recadastro(uuid, uuid, text, text, text) to service_role;

-- PixReals: plataforma antiga com ID UUID (troca em 2026-12-01).
update public.tenants
   set recadastro_legacy_id_pattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 where slug = 'pixreals' and recadastro_legacy_id_pattern is null;
