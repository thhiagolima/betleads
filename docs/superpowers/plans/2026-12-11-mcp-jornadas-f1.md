# Plano — MCP de jornadas, F1 (leitura)

Spec: `docs/superpowers/specs/2026-12-11-mcp-jornadas-design.md` (§4, §5.1, §5.2, §6.1, §6.3,
núcleos de leitura do §7.1, migração §8 itens 1–2, §7.4).
Branch: `feat/mcp-jornadas` (worktree `../betleads-mcp-jornadas`). O fix 102500 já foi trazido
(f5836a6e).

Regras gerais: TDD (teste primeiro, depois código), um commit por tarefa, `Co-Authored-By: Claude
Opus 5.5 <noreply@anthropic.com>`. Código e comentários no estilo dos arquivos vizinhos (inglês
nos comentários de código, pt-BR em tudo que o usuário ou o Claude cliente leem). Nada de
escrita em jornadas nesta fase. Não tocar no banco de prod.

## T1 — Migração

`supabase/migrations/20261231103500_mcp_jornadas.sql`, idempotente:
- `mcp_access_areas_check` → `cardinality(areas) > 0 and areas <@ array['financeiro','operacao','jornadas']::text[]`
  (drop if exists + add);
- `alter table mcp_previews add column if not exists area text not null default 'financeiro'`
  com check `area in ('financeiro','operacao','jornadas')`.
Atualizar `src/integrations/supabase/types.ts` (coluna `area` de `mcp_previews`) se o arquivo
lista as colunas. Teste de schema no padrão de `src/lib/mcp/mcp-grupo-schema.db.test.ts` (só
leitura do arquivo de migração, se é assim que ele funciona).

## T2 — Área `jornadas`

- `src/lib/mcp/access.server.ts`: `MCP_AREAS` + `AREA_LABEL.jornadas = "jornadas"`.
- `src/lib/mcp/mcp.functions.ts`: `jornadas` exige a mesma elegibilidade de `operacao`
  (`isOpsEligible`); mensagem de recusa específica; a linha do painel expõe `jornadasElegivel`
  (ou generalizar o campo, se ficar mais simples).
- `src/components/admin/mcp-access-panel.tsx`: terceira caixa "Jornadas", mesma regra de
  desabilitar da Operação.
- Testes: `access.server.test.ts`, `mcp.functions.test.ts`, `mcp-access-panel.test.tsx`.

## T3 — Núcleos de leitura de jornadas

Novos `src/lib/journeys/read.server.ts` (ou arquivos por função) com:
- `getJourneyFor({tenantId}, id)` — miolo de `getJourney` (journeys.*, journey_steps,
  `journey_metrics`, custo/ROI);
- `getJourneyContactLimitsFor(tenantId)`;
- `getJourneyActivationEstimateFor(tenantId, id, entryScope?)`;
- `getPlayerJourneysFor(tenantId, playerId)` — miolo de `getPlayerJourneys`, usando o cliente
  admin **com filtro explícito de tenant** em toda consulta (hoje usa o cliente RLS).
As server functions passam a chamar os núcleos com a casa operacional, sem mudar o resultado. Os
testes existentes dessas funções devem continuar passando sem edição (se algum mock precisar
mudar, explicar no commit).

## T4 — Ferramentas de leitura (`src/lib/mcp/jornadas/*.server.ts`)

Contrato próprio, parecido com `OpsToolDef` (`name, title, description, inputSchema, run`). Toda
ferramenta com `casa` resolve a casa por `resolverEscopoOps(userId, {tipo:"casa", id})`; a
jornada tem que ser da casa e não excluída ("Jornada não encontrada.").
1. `listar_jornadas(escopo, status?, periodo?, limite?)`: reaproveita `jornadas()` de
   `ops/jornadas.server.ts` e acrescenta `revisao_aberta: {id, versao} | null`.
2. `jornada_detalhe(casa, jornada)`: configuração em pt-BR (spec §6.1.1, incluindo trava,
   `tem_link` via `smsHasLink`, nomes de template/áudio), métricas de `getJourneyFor`, horário de
   envio da casa (`send_window_settings`, só leitura) e `revisao_aberta` com a configuração e a
   lista de diferenças (campo a campo e etapa a etapa) para a original.
3. `jornada_etapas_resultados(casa, jornada, periodo)`: `crm_results_daily` por `step_position`
   (reusar `loadResultadosCrm` ou consulta equivalente), posição -1 = "sem etapa".
4. `jornada_fila(casa, jornada)`: inscrições active/waiting/paused_by_priority/failed por posição;
   segurados por prioridade com nome da jornada vencedora; segurados por saldo (waiting + último
   `step_deferred` com `detail.reason='saldo_insuficiente'`); próximos envios nas próximas 24 h
   por hora (horário de Brasília).
5. `jornada_leads(casa, jornada, status?, etapa?, limite?)`: padrão 50, máx 200, com nome,
   telefone, id externo, status, etapa, entrou_em, proximo_envio, motivo_saida, volta, holdout;
   `truncado`.
6. `lead_jornadas(casa, telefone | id_externo)`: acha o jogador na casa (telefone normalizado como
   o resto do sistema) e devolve `getPlayerJourneysFor`. Mais de um jogador com o mesmo telefone:
   devolve os candidatos (id externo + nome) e pede o id externo.
7. `limites_contato(casa)`.
8. `estimativa_ativacao(casa, jornada, entrada?)`.
Testes por ferramenta com o fake db do padrão `ops/ops-fake-db.test-support.ts`: escopo negado,
jornada de outra casa, jornada excluída, revisões aplicadas escondidas, formato de saída.

## T5 — Registro no servidor

`src/lib/mcp/server.server.ts`:
- `registerJornadasTools` quando `identity.areas.includes("jornadas")`, `READ`,
  `area: "jornadas"`, sem `assertSemDadosPessoais`;
- `INSTRUCTIONS_JORNADAS` (spec §6.3; na F1 diz que alterações chegam numa próxima versão — não
  prometer escrita);
- `INSTRUCTIONS_BASE` cita as três áreas;
- `listar_escopos` (`read-tools.server.ts`) ganha `jornadas: {casas}` quando há a área.
Testes em `server.server.test.ts`: sem a área não registra; com a área registra as 8; operação e
financeiro continuam passando o teste de dados pessoais.

## T6 — Tutorial e ajuda

`src/routes/mcp.tsx` (`EXEMPLOS_JORNADAS`, bloco da área) e `src/help/screens/mcp.ts` (área nova
e quem pode receber). Rodar os testes de cobertura da ajuda (`src/help/*`).

## T7 — Verificação

`npm run typecheck` (ou o script equivalente), `npm test` (vitest; os `*.db.test.ts` que exigem
banco podem ficar de fora se já ficam por padrão), `npm run build`. Relatar números.
