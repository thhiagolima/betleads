-- Recadastro automático por plataforma.
--
-- A plataforma do envelope `user` com `house` + `event_label` (99Bet, Betaco,
-- BossPlay, Bravabet, ForrandoBet, Los Hermanos, Mega Sorte 7k) usa ID
-- numérico. Quando uma casa migra para ela, os jogadores se cadastram de novo
-- e ganham uma segunda conta (ForrandoBet: 237 pares; Betaco: 1.921).
--
-- merge_recadastro ganha `_new_id_pattern`: o webhook passa o padrão do ID da
-- plataforma de onde o evento veio, e a conta antiga é qualquer conta da casa
-- cujo ID NÃO segue esse padrão. Assim vale para toda casa da plataforma sem
-- configurar nada. Contas repetidas dentro da própria plataforma (ambas com
-- ID numérico) continuam separadas: podem ser multi-conta.
--
-- tenants.recadastro_legacy_id_pattern, quando preenchido, continua valendo
-- e tem precedência.

drop function if exists public.merge_recadastro(uuid, uuid, text, text, text);

create or replace function public.merge_recadastro(
  _tenant uuid,
  _player uuid,
  _cpf text default null,
  _telefone text default null,
  _nome text default null,
  _new_id_pattern text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pattern text;
  v_new text := nullif(_new_id_pattern, '');
  v_player public.players;
  v_cpf text;
  v_tel text;
  v_first text;
  v_match uuid;
  v_rule text;
  v_count integer;
begin
  select nullif(recadastro_legacy_id_pattern, '') into v_pattern
    from public.tenants where id = _tenant;
  if v_pattern is not null then
    v_new := null;
  elsif v_new is null then
    return null;
  end if;

  select * into v_player from public.players where id = _player and tenant_id = _tenant;
  if v_player.id is null or v_player.player_external_id is null then
    return null;
  end if;
  -- A conta que chega tem de ser da plataforma nova.
  if (v_pattern is not null and v_player.player_external_id ~* v_pattern)
     or (v_new is not null and v_player.player_external_id !~* v_new) then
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
       and o.player_external_id is not null
       and case when v_pattern is not null then o.player_external_id ~* v_pattern
                else o.player_external_id !~* v_new end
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
       and o.player_external_id is not null
       and case when v_pattern is not null then o.player_external_id ~* v_pattern
                else o.player_external_id !~* v_new end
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

revoke all on function public.merge_recadastro(uuid, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.merge_recadastro(uuid, uuid, text, text, text, text) to service_role;
