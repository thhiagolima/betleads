# MCP de jornadas — ler, editar (por revisão), pausar e ativar

Data: 2026-12-11
Status: rascunho para aprovação (branch feat/mcp-jornadas)
Base: MCP do financeiro (`2026-10-30-mcp-financeiro-design.md`), MCP do grupo
(`2026-11-17-mcp-grupo-design.md`) e edição de jornada ativa (migrations
`20261231100000`/`100500`/`100600`).

## 1. Intenção

Hoje o Claude só vê jornadas de forma agregada, pela ferramenta `jornadas` da área de operação:
lista, status, inscritos e resultados. O dono da casa quer conversar com o Claude sobre **cada
fluxo**: entender a configuração, onde os leads estão parados e qual etapa rende pior, e então
**mudar a configuração, pausar ou ativar** sem abrir o editor.

Sucesso é o admin perguntar "por que a Reativação 7 dias da PixReals parou de converter?",
receber as etapas com os resultados de cada uma e a fila atual, e depois dizer "troca o texto do
2º SMS e aumenta a espera para 2 dias". O Claude prepara a revisão e mostra o antes e o depois. O
admin confirma, e a revisão aparece no editor da casa exatamente como se tivesse sido feita na
tela.

## 2. Decisões do usuário (2026-12-11)

1. **Área nova `jornadas`** em `mcp_access.areas`, separada de `operacao`.
2. **Quem altera:** só quem já pode publicar jornadas na tela (`requireJourneyPublisher`: admin
   da casa ou super admin). Isso vale para todas as escritas desta área, inclusive o Express, que
   na tela o gestor também liga.
3. **Jornada ativa ou pausada é sempre editada por revisão.** O MCP nunca usa a edição ao vivo,
   mesmo quando a estrutura é a mesma. A revisão entra em vigor por uma ação separada,
   `aplicar_revisao`, também com confirmação.
4. **Tirar leads de fluxo está fora.** Nenhuma ferramenta encerra inscrição individual. Pausar com
   encerramento das inscrições (que a tela já tem) também fica fora: o MCP pausa mantendo as
   inscrições (§5.2).
5. **Dados pessoais liberados nesta área:** nome e telefone dos leads podem aparecer nas
   ferramentas de jornadas.
6. **Criar e duplicar jornada:** ficam para depois.

## 3. Não-objetivos e anti-objetivos

**Não-objetivos:** criar, duplicar, excluir ou arquivar jornada; encerrar inscrições; inscrever
lead manualmente; reviver lead morto; fluxos legados (`flows`, `sms_flows`, `email_flows`,
`call_flows`); campanhas; templates de e-mail e áudios de voz (o MCP só **escolhe** um que já
existe).

**Anti-objetivos** (seria fracasso mesmo funcionando):
- Uma alteração pelo MCP entrar em vigor numa jornada ativa sem passar pela revisão e por um
  `aplicar_revisao` confirmado.
- O MCP aceitar uma configuração que a tela recusaria: canal desligado, SMS vazio, e-mail sem
  template ativo, áudio arquivado, `ends_at` no passado, limites fora da faixa.
- Aplicar uma revisão mais curta e apagar etapas, ou estourar o tempo de 8 s (o incidente da
  betgreen v4 em 2026-11-26).
- Duas revisões abertas para a mesma jornada por causa do MCP.
- O gestor de grupo que não é admin da casa conseguir escrever.
- Dado pessoal de jogador sair pelas ferramentas de operação ou financeiro. A liberação do item 5
  vale **só** para a área de jornadas.

## 4. Dependência antes de tudo

O fix de revisão `20261231102500` (aplicar revisão mais curta não apaga etapas da original,
commit `f8219e07` em `fix/revisao-sem-apagar-etapas`) **já está aplicado em prod mas não está no
main**. A F3 depende dele. O primeiro passo da branch é trazer esse commit (cherry-pick) e
conferir que o arquivo de migração bate com o que está em `supabase_migrations` em prod.

## 5. Permissão e acesso

### 5.1 Área

- `MCP_AREAS = ["financeiro", "operacao", "jornadas"]`, e `AREA_LABEL.jornadas = "jornadas"`.
- Migração: trocar o check `mcp_access_areas_check` para incluir `jornadas`. As linhas que já
  existem não mudam.
- **Pode receber a área:** as mesmas pessoas que podem receber operação (super admin, admin de
  alguma casa ou gestor de algum grupo). A regra `isOpsEligible` é reaproveitada, e a mensagem de
  recusa ganha a variante de jornadas.
- Painel do super admin ([mcp-access-panel.tsx](../../../src/components/admin/mcp-access-panel.tsx)):
  uma terceira caixa, "Jornadas", com a mesma regra de desabilitar.
- Ferramentas registradas só se a identidade tem a área, e `assertArea("jornadas")` também no
  handler (padrão atual).

### 5.2 Escopo de leitura

Toda ferramenta recebe `casa` (id) e passa por `resolverEscopoOps(userId, {tipo: "casa", id})`.
É a mesma porta da operação: super admin, admin da casa e gestor do grupo da casa. A lista de
jornadas (`listar_jornadas`) aceita também `{tipo: "grupo"}` e `{tipo: "todas"}`, como a
ferramenta de operação.

### 5.3 Escopo de escrita

Ao **preparar** e de novo ao **confirmar**, nesta ordem:
1. nível `write` (já existe);
2. a área da prévia é `jornadas` e a identidade ainda tem essa área (novo, §7.2);
3. `requireJourneyPublisher(userId, casa)`: admin da casa ou super admin. O gestor de grupo que
   não é admin lê, mas não altera. Erro: "Somente administradores podem publicar, pausar,
   arquivar ou excluir jornadas." (texto atual);
4. `assertTenantNotDemo`: casa demo é recusada. **Também ao confirmar**, o que hoje falta inclusive
   no financeiro (§7.2);
5. `assertMcpCanWrite`: casa suspensa, cancelada ou bloqueada por cobrança é recusada, exceto para
   o super admin (já existe);
6. a jornada é da casa e não foi excluída (`deleted_at is null`).

## 6. Ferramentas

Entrada sempre em pt-BR, com `casa` e, quando é o caso, `jornada` (id). A saída segue o padrão
atual: `calculado_em`, dinheiro como número com ponto na moeda da casa e custo de envio em BRL.

### 6.1 Leitura (`readOnlyHint: true`)

| Ferramenta | Entrada | Saída |
|---|---|---|
| `listar_jornadas` | `escopo`, `status?`, `periodo?`, `limite?` | Igual à ferramenta `jornadas` da operação (mesma função), com `revisao_aberta: {id, versao} \| null` em cada jornada. |
| `jornada_detalhe` | `casa`, `jornada` | Configuração completa (§6.1.1), métricas desde o início (`journey_metrics`: inscritos por status, saídas por motivo, enviados por canal, custo, recuperado, ROI) e `revisao_aberta` com a configuração da revisão e as diferenças para a original. |
| `jornada_etapas_resultados` | `casa`, `jornada`, `periodo` | Por posição de etapa (`crm_results_daily`, `source_type 'journey'`, `step_position`): enviados, falhas, custo, destinatários, cliques humanos, conversões e receita direta. Posição `-1` vem como "sem etapa". |
| `jornada_fila` | `casa`, `jornada` | Agora: inscritos ativos, esperando e segurados por prioridade, **por etapa**. Segurados por prioridade com o nome da jornada que venceu. Segurados por saldo (esperando, com o último `step_deferred` de motivo `saldo_insuficiente`). Próximos envios das próximas 24 h por hora. Falhas. |
| `jornada_leads` | `casa`, `jornada`, `status?`, `etapa?`, `limite?` (padrão 50, máx 200) | Inscrições com nome, telefone, id externo, status, etapa, `entrou_em`, `proximo_envio`, `motivo_saida`, `volta` (loop) e holdout. `truncado`. |
| `lead_jornadas` | `casa`, `telefone` ou `id_externo` | O que o painel do jogador mostra (`getPlayerJourneys`): jornadas do lead (até 40), mensagens nas últimas 24 h e 7 dias contra os limites, e a última mensagem. |
| `limites_contato` | `casa` | `journey_contact_limits` da casa: máx em 24 h, máx em 7 dias, lead morto ligado e limite. |
| `estimativa_ativacao` | `casa`, `jornada`, `entrada?` (`so_novos` \| `incluir_base`) | `getJourneyActivationEstimate`: quantos são elegíveis, preço por SMS, custo do primeiro envio e custo por lead que passa o fluxo inteiro. |

Essas ferramentas **não** passam por `assertSemDadosPessoais` (decisão 5). O teste de forma
continua valendo para operação e financeiro.

#### 6.1.1 Configuração completa, em pt-BR

- `nome`, `descricao`, `status`, `versao`, `gatilho` (`tipo` + `config`), `regras_entrada`,
  `regras_saida`.
- `limite_diario`, `intervalo_horas` (cooldown), `prioridade` (1–100), `familia_conflito` e
  `trava`: `sem_trava` (`coexist`; `exclusive` legado também aparece como `sem_trava`) ou
  `com_prioridade` (`pause_lower_priority`).
- `termina_em`, `holdout_percent`, `objetivo`, `express`, `ativada_em`.
- `etapas[]`: `posicao`, `tipo`, `ligada` e a configuração por tipo:
  - `sms`: `texto`, `variantes[]` (rodízio), `encurtar_links`, `remetente`, `dominio_curto` e
    `tem_link` (calculado com `smsHasLink`);
  - `email`: `template` (id + nome), `remetente`, `dominio_curto`;
  - `voz`: `audio` (id + nome), `bina`, `tentativas`, `intervalo_tentativa_s`;
  - `espera`: `segundos` ou `ate_horario` (`HH:MM`, Brasília);
  - `fim`: `voltar_para_etapa`, `max_voltas`.

O **horário de envio** é da casa (`send_window_settings`), não da jornada. A ferramenta
`jornada_detalhe` mostra esse horário como informação, mas o MCP não o altera.

### 6.2 Escrita (preparar → `confirmar_alteracao`)

Cada `preparar_*` devolve `{codigo_confirmacao, expira_em, linhas, avisos}` (padrão atual). As
`linhas` são o antes e o depois em linguagem de leigo. A alteração só acontece em
`confirmar_alteracao`.

#### `preparar_edicao_jornada(casa, jornada, alteracoes)`

`alteracoes` é um **patch**: só o que muda.
- Campos gerais: `nome`, `descricao`, `limite_diario`, `intervalo_horas`, `prioridade`,
  `familia_conflito`, `trava`, `termina_em`, `holdout_percent`, `regras_entrada`, `regras_saida`,
  `gatilho`.
- Etapas, de uma de duas formas:
  - `etapas_editar: [{posicao, ...campos do tipo}]` muda campos de etapas que já existem, sem
    mudar a estrutura;
  - `etapas: [...]` substitui a lista inteira (adicionar, remover ou reordenar). Máximo de 100
    etapas, como na tela.

Para onde vai a alteração:
- **Rascunho sem `revision_of`:** edita o próprio rascunho (como a tela).
- **Ativa ou pausada sem revisão aberta:** cria a revisão `vN+1` (rascunho com `revision_of`).
  Para isso, `save_journey_draft` ganha `p_force_revision boolean default false`, que pula o
  caminho da edição ao vivo. A tela continua chamando sem o parâmetro e não muda de
  comportamento.
- **Ativa ou pausada com revisão aberta** (rascunho com `revision_of = jornada`, não excluído):
  edita **essa** revisão, aplicando o patch sobre ela, e não sobre a original. Se houver mais de
  uma aberta (criadas pela tela), usa a mais nova e avisa.
- **Revisão passada direto como `jornada`:** edita a revisão.

O patch é aplicado sobre a configuração atual do alvo, e o resultado passa pelo **mesmo** núcleo
do `saveJourney` (`saveJourneyFor`, §7.1). Esse núcleo faz o zod `journeyInputSchema`, verifica
template e remetente de e-mail, áudio, `assertNoNewDisabledChannelSteps` e `ends_at` no futuro,
chama a RPC e faz o update de prioridade, trava, `ends_at` e holdout **no id que a RPC devolveu**
(com revisão forçada, esse id é o rascunho; a promoção já copia esses campos).

`avisos` (não bloqueiam):
- SMS sem link (em qualquer variante), com o mesmo critério da tela;
- "Vai criar a revisão vN+1. A jornada ativa continua igual até você aplicar a revisão.";
- etapas removidas, e o que acontece com quem está nelas ao aplicar;
- `limite_diario` caindo mais de 50%;
- troca de gatilho ou de regras de entrada.

#### `preparar_aplicar_revisao(casa, jornada)`

`jornada` é a original ou a revisão. As `linhas` mostram as diferenças entre a revisão e a
original. Ao confirmar, chama `setJourneyStatusFor(..., status: "active")` na revisão, e a
promoção é a já existente (`promote_journey_revision`, com o fix §4). Isso vale para jornada
pausada também: a original recebe a revisão e **mantém o status pausado**. *O builder confere* se
`promote_journey_revision` preserva o status; se não preservar, o MCP recusa aplicar revisão em
jornada pausada com a mensagem "Ative a jornada antes de aplicar a revisão" e isso vira item
aberto.

#### `preparar_status_jornada(casa, jornada, acao)`

`acao` é `ativar` ou `pausar`.
- **ativar** (rascunho ou pausada): exige `entrada` (`so_novos` \| `incluir_base`) na primeira
  ativação. Na reativação de uma pausada, a regra de entrada salva é mantida. As `linhas` trazem a
  estimativa (`estimativa_ativacao`): elegíveis e custo do primeiro envio. Aviso de saldo quando a
  carteira da casa (BRL) for menor que o custo do primeiro envio. Rascunho com `revision_of` é
  recusado aqui; use `preparar_aplicar_revisao`.
- **pausar**: sempre **mantém** as inscrições (`closeEnrollments: false`). As `linhas` dizem
  quantos leads ficam parados e onde.
- Validações do `setJourneyStatus` (ao menos uma etapa de envio, SMS com texto, e-mail com
  template, áudio válido, canais) no mesmo núcleo.

#### `preparar_express(casa, jornada, ligado)`

`toggleJourneyExpress` com as dependências montadas no servidor. Permissão de publicador (decisão
2). O aviso explica que ligar o Express coloca na fila agora os leads que estavam esperando.

#### `preparar_limites_contato(casa, max_24h?, max_7d?, lead_morto?, limite_lead_morto?)`

Upsert de `journey_contact_limits` com as faixas da tela (`max_24h` de 1 a 1000, `max_7d` de 1 a
5000 e ≥ `max_24h`). **Aviso fixo:** "Vale para todas as jornadas da casa." Grava um
`journey_events` sem jornada, ou um `auditTenant` se a tabela de eventos exigir jornada (*o
builder confere*).

### 6.3 Instruções do servidor

`INSTRUCTIONS_JORNADAS` só entra quando a identidade tem a área. Conteúdo:
- comece por `listar_jornadas` e depois `jornada_detalhe`;
- em jornada ativa, a edição vira revisão e só vale depois de `preparar_aplicar_revisao`;
- nunca confirme sem o usuário ver as linhas;
- o MCP não tira leads de fluxo nem exclui jornadas;
- o horário de envio é da casa;
- a fila e os resultados são atualizados a cada 15 min (Central de Resultados).

## 7. Mudanças de infraestrutura

### 7.1 Núcleos extraídos (sem mudar a tela)

Em `src/lib/journeys.functions.ts`, cada handler vira uma chamada a um núcleo `*For` que recebe
`{userId, tenantId, auditMetadata?}` explícito, no lugar de `resolveOperationalTenantId`:

| Núcleo | Usado por |
|---|---|
| `getJourneyFor` | `getJourney` |
| `saveJourneyFor` (+ `forceRevision`) | `saveJourney` |
| `setJourneyStatusFor` | `setJourneyStatus` |
| `setJourneyExpressFor` | `setJourneyExpress` |
| `getJourneyContactLimitsFor` / `saveJourneyContactLimitsFor` | `getJourneyContactLimits` / `saveJourneyContactLimits` |
| `getJourneyActivationEstimateFor` | `getJourneyActivationEstimate` |
| `getPlayerJourneysFor` | `getPlayerJourneys` |

A tela continua chamando a server function, que chama o núcleo com a casa operacional. Os testes
atuais das server functions precisam passar sem mudança. Os núcleos ficam em
`src/lib/journeys/*.server.ts`, para nada `*.server` vazar para o bundle (`npm run build` antes do
push).

**Origem nos eventos:** `auditMetadata` (`{origem: "mcp", connectionId, clientId, previewCode}`)
vai para o `detail` dos `journey_events` que o núcleo grava (`live_edited`, `draft_saved`,
`status_changed`, `revision_applied`, `express_changed`). Para os eventos gravados dentro de RPCs,
o núcleo grava um evento extra `mcp_change` com a mesma origem, para não mexer em todas as RPCs.

### 7.2 Escrita genérica por área

- `WriteActionName` passa a incluir `jornada_edicao`, `jornada_aplicar_revisao`, `jornada_status`,
  `jornada_express` e `jornada_limites`.
- `WriteAction` ganha `area: McpArea` e troca `permission` (só financeiro) por
  `authorize(userId, tenantId)`. As ações do financeiro passam a usar
  `authorize = requirePermission(...)` (sem mudar o comportamento); as de jornadas usam
  `requireJourneyPublisher`.
- `ServerContext` sai de `finance.functions` para um tipo comum em `src/lib/mcp`.
- `mcp_previews` ganha `area text not null default 'financeiro'`.
- `confirmar_alteracao` sai de `registerFinanceTools`. Ela é registrada uma vez quando a
  identidade tem qualquer área com escrita (financeiro ou jornadas), e ao confirmar conferem-se a
  área da prévia (`assertArea(identity, preview.area)`) e `assertTenantNotDemo`.
- `snapshot` das ações de jornada: `{status, version, updated_at}` da jornada e da revisão aberta,
  mais o hash das etapas. Se algo mudar entre preparar e confirmar, a resposta é "A jornada mudou
  desde a prévia; prepare de novo." (o mesmo `sameJson` de hoje).
- O limite de 30 confirmações por hora por usuário continua, somando as áreas.

### 7.3 Log

`mcp_call_log.args` corta em 4 KB como hoje. Os argumentos de `lead_jornadas` (telefone) ficam no
log; o log já é restrito ao super admin.

### 7.4 Tutorial e ajuda

- `/mcp` ([src/routes/mcp.tsx](../../../src/routes/mcp.tsx)): `EXEMPLOS_JORNADAS` e
  `EXEMPLOS_ALTERACOES_JORNADAS`, além do card "Como o Claude altera jornadas" com a revisão
  explicada.
- [src/help/screens/mcp.ts](../../../src/help/screens/mcp.ts): incluir a área de jornadas e a regra
  de quem pode recebê-la.
- O tutorial do CRM (Claude mantém a cada mudança de UI) ganha a nova caixa do painel do super
  admin.

## 8. Migração

`supabase/migrations/2026121110xxxx_mcp_jornadas.sql` (número depois do maior que existir no main),
idempotente, contendo:
1. o check de `mcp_access.areas` com `jornadas`;
2. `mcp_previews.area`;
3. `save_journey_draft(..., p_force_revision boolean default false)`, recriada a partir da
   **última** definição em prod (*o builder confere* se alguma migração depois de `100000` a
   redefiniu), com `drop function` da assinatura antiga dentro da mesma transação para não ficar
   ambígua.

Aplicar no banco **antes** do push para o main, porque o deploy segue o main.

## 9. Fases

- **F1 — leitura:** §4 (trazer o fix), §5.1, §5.2, §6.1, §6.3, núcleos de leitura do §7.1 e
  migração itens 1 e 2. Já é útil sozinha.
- **F2 — status e express:** §7.2, `preparar_status_jornada`, `preparar_express` e
  `confirmar_alteracao` genérica.
- **F3 — edição por revisão:** `saveJourneyFor` + `p_force_revision` (migração item 3),
  `preparar_edicao_jornada`, `preparar_aplicar_revisao` e `preparar_limites_contato`.
- Tutorial e ajuda acompanham cada fase.

## 10. Testes que importam

- Sem a área `jornadas`, nenhuma ferramenta da área aparece, e chamar direto dá o erro de área.
- O gestor de grupo lê a jornada de uma casa do grupo, mas `preparar_*` dá o erro de
  administrador. O gestor da casa (papel `gestor`) não vê nada. O admin da casa X não lê nem
  altera a casa Y passando o id.
- Uma prévia criada com a área `jornadas` não confirma se a área foi retirada depois. Casa que
  virou demo, suspensa ou bloqueada entre preparar e confirmar é recusada.
- Editar uma jornada ativa com a **mesma estrutura** cria revisão: a original não muda nada
  (`journey_steps.config` igual, sem `live_edited`).
- Editar de novo atualiza a mesma revisão e não cria uma segunda.
- Aplicar uma revisão mais curta não apaga etapas executadas e termina abaixo de 8 s numa jornada
  com 30 etapas (fixture como a da betgreen).
- Uma configuração que a tela recusa (canal desligado, SMS vazio, template inativo, áudio
  arquivado, `ends_at` passado) é recusada já no preparar, com a mesma mensagem.
- Pausar pelo MCP nunca encerra inscrições (`exited` com `journey_paused_closed` = 0).
- Mudança na jornada entre preparar e confirmar dá "A jornada mudou desde a prévia".
- `getJourney`, `saveJourney`, `setJourneyStatus`, `setJourneyExpress` e limites pela tela
  continuam com o mesmo resultado de antes da extração.
- As ferramentas de operação e financeiro continuam passando no teste de "sem dados pessoais";
  só as de jornadas ficam fora dele.
- Os eventos gravados por alterações do MCP têm `origem: "mcp"`.

## 11. Itens conferidos (2026-12-11, leitura em prod)

1. `promote_journey_revision` **não** preserva o status: aplicar revisão passa pelo
   `setJourneyStatus(active)`, que ativa a original. Regra adotada: `preparar_aplicar_revisao` em
   jornada pausada é recusado com "Ative a jornada antes de aplicar a revisão."
2. `save_journey_draft` em prod é a de `20261231100000` (mesmo hash). A migração da F3 parte dela.
3. `journey_events.journey_id` é NOT NULL: a alteração de limites de contato grava `auditTenant`.
4. O fix `20261231102500` trazido para a branch (f5836a6e) é idêntico ao de prod (mesmo hash de
   `promote_journey_revision`) e já está registrado em `schema_migrations`.
