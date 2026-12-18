-- 2FA obrigatório (18/12/2026): derruba todo acesso emitido antes do código.
-- Rodar UMA vez, logo DEPOIS do deploy do app com o 2FA (senão as pessoas
-- entram de novo pela versão antiga, sem código).
--
-- - auth.sessions: todos os logins (inclusive demo e super admin). Os refresh
--   tokens caem junto (FK on delete cascade). Um access token já emitido
--   ainda vale até expirar (<= 1 h), mas é aal1 e o servidor recusa.
-- - api_keys: todas as chaves da API de dados; quem usa cria outra (já com 2FA).
-- - mcp_connections: todas as conexões do Claude; os tokens param de valer na
--   hora. mcp_access (o nível liberado para cada pessoa) fica: basta conectar
--   de novo, e o consentimento já exige o código.
--
-- Conferir os números do "antes" e do "depois" antes do commit.

begin read write;

select
  (select count(*) from auth.sessions) as sessoes,
  (select count(*) from public.api_keys where revoked_at is null) as chaves_api_ativas,
  (select count(*) from public.mcp_connections where revoked_at is null) as conexoes_mcp_ativas;

delete from auth.sessions;

update public.api_keys set revoked_at = now() where revoked_at is null;

update public.mcp_connections set revoked_at = now() where revoked_at is null;

select
  (select count(*) from auth.sessions) as sessoes,
  (select count(*) from auth.refresh_tokens where revoked = false) as refresh_tokens_ativos,
  (select count(*) from public.api_keys where revoked_at is null) as chaves_api_ativas,
  (select count(*) from public.mcp_connections where revoked_at is null) as conexoes_mcp_ativas;

commit;
