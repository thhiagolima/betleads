-- 2FA obrigatório também no banco (F3, 18/12/2026).
--
-- O app já recusa server function sem o código (src/lib/mfa-guard.ts), mas
-- quem tem só a senha consegue um token aal1 direto do Supabase e falaria com
-- o PostgREST (tabelas, views e RPCs, inclusive SECURITY DEFINER) sem passar
-- pelo app. Aqui:
--
-- 1. public.mfa_request_ok(): o token da requisição passou pelo código (aal2)
--    — ou é login de demonstração — E a sessão dele ainda existe (revogação
--    vale na hora, sem esperar o token expirar).
-- 2. public.mfa_pre_request(): roda antes de TODA requisição do PostgREST
--    (pgrst.db_pre_request). Só olha o papel `authenticated`: anon (páginas
--    públicas) e service_role (servidor, crons, webhooks) passam direto.
-- 3. Realtime não passa pelo PostgREST: policy RESTRICTIVE de leitura nas
--    tabelas publicadas em supabase_realtime.
--
-- Desfazer (se travar o acesso):
--   alter role authenticator reset pgrst.db_pre_request;
--   notify pgrst, 'reload config';
--   + drop policy mfa_aal2_guard on <cada tabela do realtime>;

create or replace function public.mfa_request_ok()
returns boolean
language plpgsql
stable
security definer
set search_path = public, auth
as $$
declare
  c jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  sid uuid;
begin
  if c is null then
    return false;
  end if;
  if coalesce(c->>'aal', '') <> 'aal2'
     and coalesce((c->'app_metadata'->>'is_demo_user')::boolean, false) is not true then
    return false;
  end if;
  begin
    sid := nullif(c->>'session_id', '')::uuid;
  exception when others then
    return false;
  end;
  return sid is not null and exists (select 1 from auth.sessions s where s.id = sid);
end;
$$;

revoke all on function public.mfa_request_ok() from public, anon;
grant execute on function public.mfa_request_ok() to authenticated, service_role;

-- Sem SECURITY DEFINER: precisa ver o papel da requisição (current_user).
create or replace function public.mfa_pre_request()
returns void
language plpgsql
stable
set search_path = public
as $$
begin
  if current_user <> 'authenticated' then
    return;
  end if;
  if not public.mfa_request_ok() then
    raise exception using
      errcode = '42501',
      message = 'MFA_REQUIRED: confirme o código do Google Authenticator para continuar.',
      hint = 'Sessão sem verificação em duas etapas ou já encerrada.';
  end if;
end;
$$;

grant execute on function public.mfa_pre_request() to anon, authenticated, service_role;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticator') then
    execute 'alter role authenticator set pgrst.db_pre_request = ''public.mfa_pre_request''';
    perform pg_notify('pgrst', 'reload config');
  end if;
end $$;

-- Realtime: só entrega mudança de linha para quem passou pelo código.
do $$
declare
  t record;
begin
  for t in
    select schemaname, tablename
      from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public'
  loop
    execute format('drop policy if exists mfa_aal2_guard on %I.%I', t.schemaname, t.tablename);
    execute format(
      'create policy mfa_aal2_guard on %I.%I as restrictive for select to authenticated using ((select public.mfa_request_ok()))',
      t.schemaname, t.tablename
    );
  end loop;
end $$;
