-- MCP de jornadas, fase 1 (docs/superpowers/specs/2026-12-11-mcp-jornadas-design.md §5.1, §8).
--
-- O MCP ganha a terceira área, jornadas (ler cada fluxo; as alterações chegam
-- nas próximas fases). Esta migração:
--   1. `mcp_access.areas`: o check passa a aceitar `jornadas`. As linhas que
--      já existem não mudam, então ninguém ganha a área sem o super admin
--      ligar no painel.
--   2. `mcp_previews.area`: a área de cada prévia. As prévias que já existem
--      (e as do financeiro) ficam com `financeiro`; a confirmação genérica da
--      F2 confere a área da prévia contra a identidade.
--
-- Idempotente.

-- ---------------------------------------------------------------------------
-- 1. Áreas liberadas por usuário
-- ---------------------------------------------------------------------------

alter table public.mcp_access drop constraint if exists mcp_access_areas_check;
alter table public.mcp_access
  add constraint mcp_access_areas_check
  check (
    cardinality(areas) > 0
    and areas <@ array['financeiro', 'operacao', 'jornadas']::text[]
  );

-- ---------------------------------------------------------------------------
-- 2. Área de cada prévia de escrita
-- ---------------------------------------------------------------------------

alter table public.mcp_previews
  add column if not exists area text not null default 'financeiro';

alter table public.mcp_previews drop constraint if exists mcp_previews_area_check;
alter table public.mcp_previews
  add constraint mcp_previews_area_check
  check (area in ('financeiro', 'operacao', 'jornadas'));
