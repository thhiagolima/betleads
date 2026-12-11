// MCP de jornadas §6.1: listar_jornadas, jornada_detalhe,
// jornada_etapas_resultados, limites_contato and estimativa_ativacao.
// Every tool with `casa` goes through casaDaJornada / resolverCasa first
// (./common.server) and only reads that house's rows.
import { z } from "zod";

import {
  getJourneyActivationEstimateFor,
  getJourneyContactLimitsFor,
  getJourneyFor,
} from "@/lib/journeys/read.server";

import type { McpIdentity } from "../access.server";
import { opsDb } from "../ops/campanhas-data.server";
import { jornadas, jornadasInput, type JornadaLinha } from "../ops/jornadas.server";
import { periodoOps, toRange } from "../ops/runner.server";
import {
  casaDaJornada,
  casaInput,
  casaResumo,
  JOURNEY_COLUMNS,
  jornadaInput,
  resolverCasa,
  revisoesAbertas,
  type JourneyRow,
} from "./common.server";
import {
  carregarRefs,
  diferencas,
  formatarJornada,
  tipoEtapa,
  type StepRow,
} from "./configuracao.server";

type Row = Record<string, unknown>;

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (value: number) => Math.round(value * 100) / 100;
const numMap = (value: unknown): Record<string, number> =>
  value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value as Row).map(([k, v]) => [k, num(v)]))
    : {};

/**
 * Global journey send window (migration 20261231103600_journey_janela_envio):
 * SMS, e-mail and voice steps only go out 08h–22h Brasília; the night backlog
 * is spread from 08h. The old per-house window stays retired.
 */
export const HORARIO_ENVIO =
  "As etapas de SMS, e-mail e voz das jornadas só saem das 08h às 22h (horário de Brasília), em todas as casas; o que vence de noite fica para a manhã e é distribuído a partir das 08h. Esperas e fim de fluxo andam a qualquer hora. Para mandar só a partir de um horário, a jornada usa uma etapa de espera com ate_horario.";

// ─── listar_jornadas ────────────────────────────────────────────────────────

export type JornadaListada = JornadaLinha & {
  revisao_aberta: { id: string; versao: number | null } | null;
  /** For a row that is itself an open revision: the original's id. */
  revisao_de: string | null;
};

/** `listar_jornadas`: the operação `jornadas` list plus each journey's open revision. */
export async function listarJornadas(
  identity: McpIdentity,
  args: z.input<typeof jornadasInput>,
  now: Date = new Date(),
) {
  const result = await jornadas(identity, args, now);
  const revisions = await revisoesAbertas(result.casas.map((casa) => casa.id));
  const originalOf = new Map<string, string>();
  for (const [original, list] of revisions) {
    for (const revision of list) originalOf.set(revision.id, original);
  }
  const lista: JornadaListada[] = result.jornadas.map((linha) => {
    const open = revisions.get(linha.id)?.[0];
    return {
      ...linha,
      revisao_aberta: open ? { id: open.id, versao: open.versao } : null,
      revisao_de: originalOf.get(linha.id) ?? null,
    };
  });
  return { ...result, jornadas: lista };
}

// ─── jornada_detalhe ────────────────────────────────────────────────────────

export const jornadaDetalheInput = z.object({ casa: casaInput, jornada: jornadaInput });

async function stepsOf(casaId: string, journeyId: string): Promise<StepRow[]> {
  const { data, error } = await opsDb()
    .from("journey_steps")
    .select("id,position,step_type,is_enabled,label,config")
    .eq("journey_id", journeyId)
    .eq("tenant_id", casaId)
    .order("position");
  if (error) throw new Error(error.message);
  return (data ?? []) as StepRow[];
}

/** A journey row of the house (not deleted), or null. */
async function journeyRow(casaId: string, id: string): Promise<JourneyRow | null> {
  const { data, error } = await opsDb()
    .from("journeys")
    .select(JOURNEY_COLUMNS)
    .eq("id", id)
    .eq("tenant_id", casaId)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as JourneyRow | null) ?? null;
}

/**
 * `jornada_detalhe`: configuration in pt-BR, metrics since the beginning
 * (`journey_metrics` through getJourneyFor), the house's send hours and the
 * open revision with its differences to the original. Passing a revision
 * shows it against its original.
 */
export async function jornadaDetalhe(
  identity: McpIdentity,
  args: z.input<typeof jornadaDetalheInput>,
) {
  const data = jornadaDetalheInput.parse(args);
  const { casa, jornada } = await casaDaJornada(identity, data.casa, data.jornada);
  const view = await getJourneyFor({ tenantId: casa.id }, jornada.id);
  const steps = (view.steps ?? []) as StepRow[];

  // The revision to compare: the journey's own open one, or the journey
  // itself when it is a revision (then compared to its original).
  const avisos: string[] = [];
  let revisao: Row | null = null;
  const isRevision = !!jornada.revision_of;
  const originalId = isRevision ? jornada.revision_of! : jornada.id;
  const open = (await revisoesAbertas([casa.id], [originalId])).get(originalId) ?? [];
  if (open.length > 1) {
    avisos.push(
      `Há ${open.length} revisões abertas desta jornada; a mais nova (${open[0].id}) é a considerada.`,
    );
  }

  const [revisionJourney, originalJourney] = isRevision
    ? [jornada, await journeyRow(casa.id, originalId)]
    : [open[0] ? await journeyRow(casa.id, open[0].id) : null, jornada];
  if (revisionJourney && originalJourney) {
    const [revSteps, origSteps] = await Promise.all([
      isRevision ? steps : stepsOf(casa.id, revisionJourney.id),
      isRevision ? stepsOf(casa.id, originalJourney.id) : steps,
    ]);
    const refs = await carregarRefs(casa.id, [...revSteps, ...origSteps]);
    const revConfig = formatarJornada(revisionJourney, revSteps, refs);
    const origConfig = formatarJornada(originalJourney, origSteps, refs);
    revisao = {
      id: revisionJourney.id,
      versao: revConfig.versao,
      original: originalJourney.id,
      configuracao: isRevision ? null : revConfig,
      diferencas: diferencas(origConfig, revConfig),
    };
  }

  const refs = await carregarRefs(casa.id, steps);
  const metrics = view.metrics;
  return {
    casa: casaResumo(casa),
    moeda_custo: "BRL" as const,
    configuracao: formatarJornada(jornada, steps, refs),
    metricas_desde_o_inicio: {
      inscritos: { total: metrics.total, por_status: numMap(metrics.byStatus) },
      saidas_por_motivo: numMap(metrics.exits),
      inscritos_por_etapa: numMap(metrics.positions),
      enviados_por_canal: Object.entries(numMap(metrics.sentByChannel)).map(
        ([canal, enviados]) => ({ canal, enviados }),
      ),
      custo_brl: round2(metrics.cost),
      receita_recuperada: round2(metrics.recovered),
      // Recovery is in the house currency and cost in BRL: no ROI without exchange.
      roi: casa.moeda === "BRL" && metrics.roi != null ? round2(metrics.roi) : null,
    },
    horario_envio: HORARIO_ENVIO,
    revisao_aberta: revisao,
    avisos,
  };
}

// ─── jornada_etapas_resultados ──────────────────────────────────────────────

export const jornadaEtapasInput = z.object({
  casa: casaInput,
  jornada: jornadaInput,
  periodo: periodoOps,
});

const PAGE = 1000;
const MAX_PAGES = 50;

type EtapaResultado = {
  posicao: number;
  tipo: string;
  enviados: number;
  falhas: number;
  custo_brl: number;
  destinatarios: number;
  cliques_humanos: number;
  conversoes_diretas: number;
  receita_direta: number;
};

/**
 * `jornada_etapas_resultados`: Central de Resultados (crm_results_daily,
 * source_type 'journey', source_id = journey) summed per step_position over
 * the period. Position -1 is "sem etapa" (clicks/conversions the Central
 * could not tie to a step). `destinatarios` is the sum of the daily counts.
 */
export async function jornadaEtapasResultados(
  identity: McpIdentity,
  args: z.input<typeof jornadaEtapasInput>,
  now: Date = new Date(),
) {
  const data = jornadaEtapasInput.parse(args);
  const { casa, jornada } = await casaDaJornada(identity, data.casa, data.jornada);
  const periodo = toRange(data.periodo, now);
  const steps = await stepsOf(casa.id, jornada.id);
  const typeAt = new Map(steps.map((step) => [Number(step.position), tipoEtapa(step.step_type)]));

  const byPosition = new Map<number, EtapaResultado>();
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data: rows, error } = await opsDb()
      .from("crm_results_daily")
      .select(
        "metric_date,source_key,step_position,player_state,sent,failed,cost,recipients,human_clicks,direct_conversions,direct_revenue",
      )
      .eq("tenant_id", casa.id)
      .eq("source_type", "journey")
      .eq("source_id", jornada.id)
      .gte("metric_date", periodo.inicio)
      .lte("metric_date", periodo.fim)
      .order("metric_date")
      .order("source_key")
      .order("step_position")
      .order("player_state")
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(error.message);
    for (const row of (rows ?? []) as Row[]) {
      const position = row.step_position == null ? -1 : Number(row.step_position);
      const acc = byPosition.get(position) ?? {
        posicao: position,
        tipo: position < 0 ? "sem etapa" : (typeAt.get(position) ?? "etapa removida"),
        enviados: 0,
        falhas: 0,
        custo_brl: 0,
        destinatarios: 0,
        cliques_humanos: 0,
        conversoes_diretas: 0,
        receita_direta: 0,
      };
      acc.enviados += num(row.sent);
      acc.falhas += num(row.failed);
      acc.custo_brl += num(row.cost);
      acc.destinatarios += num(row.recipients);
      acc.cliques_humanos += num(row.human_clicks);
      acc.conversoes_diretas += num(row.direct_conversions);
      acc.receita_direta += num(row.direct_revenue);
      byPosition.set(position, acc);
    }
    if ((rows ?? []).length < PAGE) break;
  }

  const etapas = Array.from(byPosition.values())
    .sort((a, b) => a.posicao - b.posicao)
    .map((etapa) => ({
      ...etapa,
      custo_brl: round2(etapa.custo_brl),
      receita_direta: round2(etapa.receita_direta),
    }));
  const total = etapas.reduce(
    (acc, etapa) => {
      acc.enviados += etapa.enviados;
      acc.falhas += etapa.falhas;
      acc.custo_brl = round2(acc.custo_brl + etapa.custo_brl);
      acc.cliques_humanos += etapa.cliques_humanos;
      acc.conversoes_diretas += etapa.conversoes_diretas;
      acc.receita_direta = round2(acc.receita_direta + etapa.receita_direta);
      return acc;
    },
    {
      enviados: 0,
      falhas: 0,
      custo_brl: 0,
      cliques_humanos: 0,
      conversoes_diretas: 0,
      receita_direta: 0,
    },
  );
  return {
    casa: casaResumo(casa),
    jornada: { id: jornada.id, nome: String(jornada.name ?? "").trim(), status: jornada.status },
    periodo: { inicio: periodo.inicio, fim: periodo.fim, preset: periodo.preset },
    moeda_custo: "BRL" as const,
    etapas,
    totais: total,
    observacao:
      "Números da Central de Resultados, recalculados a cada 15 minutos. Custo em BRL; receita direta (depósitos depois de um clique) na moeda da casa. destinatarios soma os dias (um lead em dois dias conta duas vezes).",
  };
}

// ─── limites_contato ────────────────────────────────────────────────────────

export const limitesContatoInput = z.object({ casa: casaInput });

/** `limites_contato`: the house's per-lead message limits (all its journeys). */
export async function limitesContato(
  identity: McpIdentity,
  args: z.input<typeof limitesContatoInput>,
) {
  const data = limitesContatoInput.parse(args);
  const casa = await resolverCasa(identity, data.casa);
  const limits = await getJourneyContactLimitsFor(casa.id);
  return {
    casa: casaResumo(casa),
    max_24h: limits.max24h,
    max_7d: limits.max7d,
    lead_morto: limits.deadLeadEnabled,
    limite_lead_morto: limits.deadLeadThreshold,
    observacao:
      "Vale para todas as jornadas da casa. null = sem limite. lead_morto: depois de limite_lead_morto mensagens sem resposta o lead sai das jornadas.",
  };
}

// ─── estimativa_ativacao ────────────────────────────────────────────────────

export const estimativaAtivacaoInput = z.object({
  casa: casaInput,
  jornada: jornadaInput,
  entrada: z
    .enum(["so_novos", "incluir_base"])
    .optional()
    .describe(
      "so_novos: só quem entrar daqui em diante; incluir_base (padrão): também quem já está na base e cumpre a entrada agora.",
    ),
});

/**
 * `estimativa_ativacao`: getJourneyActivationEstimateFor (same numbers as the
 * publish dialog). With `so_novos` nobody from the base enters now, so the
 * first send costs nothing up front; the per-lead pass cost still applies.
 */
export async function estimativaAtivacao(
  identity: McpIdentity,
  args: z.input<typeof estimativaAtivacaoInput>,
) {
  const data = estimativaAtivacaoInput.parse(args);
  const { casa, jornada } = await casaDaJornada(identity, data.casa, data.jornada);
  const estimate = await getJourneyActivationEstimateFor(casa.id, jornada.id);
  const entrada = data.entrada ?? "incluir_base";
  const soNovos = entrada === "so_novos";
  return {
    casa: casaResumo(casa),
    jornada: { id: jornada.id, nome: String(jornada.name ?? "").trim(), status: jornada.status },
    entrada,
    moeda_custo: "BRL" as const,
    suportada: estimate.supported,
    base_elegivel: estimate.eligible,
    entram_agora: soNovos ? 0 : estimate.eligible,
    preco_sms_brl: estimate.pricePerSms,
    custo_primeiro_envio_brl: soNovos
      ? 0
      : estimate.firstSendCost == null
        ? null
        : round2(estimate.firstSendCost),
    etapas_sms: estimate.smsSteps,
    custo_por_lead_fluxo_completo_brl: round2(estimate.costPerPlayerPass),
    observacao: estimate.supported
      ? "Elegíveis contados com a mesma regra de entrada do scanner. Custo do SMS por segmento, em BRL."
      : "Este gatilho só inscreve no momento do evento: não há base para incluir.",
  };
}
