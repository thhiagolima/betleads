// MCP de jornadas §6.1: jornada_fila, jornada_leads and lead_jornadas — the
// enrollments of one journey right now, and the journeys of one lead. These
// tools carry the lead's name and phone (decision 5 of the spec: personal
// data is allowed in the jornadas area only). Every query is filtered by the
// house that casaDaJornada / resolverCasa returned.
import { z } from "zod";

import { getPlayerJourneysFor } from "@/lib/journeys/read.server";
import { normalizePlayerPhone } from "@/lib/phone-normalization";
import { ENROLLMENT_STATUS_LABELS, EXIT_REASON_LABELS } from "@/lib/player-journeys";

import type { McpIdentity } from "../access.server";
import { chunks, opsDb } from "../ops/campanhas-data.server";
import { casaDaJornada, casaInput, casaResumo, jornadaInput, resolverCasa } from "./common.server";
import { tipoEtapa } from "./configuracao.server";

type Row = Record<string, unknown>;

const PAGE = 1000;
/** Open enrollments read per call (50k); above it the queue is marked `parcial`. */
const FILA_MAX_PAGES = 50;
/** Waiting enrollments checked for a balance hold (their step_deferred events). */
const SALDO_MAX_VERIFICADOS = 1000;
const HOUR_MS = 3_600_000;

const QUEUE_STATUSES = ["active", "waiting", "paused_by_priority", "failed"] as const;

const jornadaResumo = (row: { id: string; name: string | null; status: string }) => ({
  id: row.id,
  nome: String(row.name ?? "").trim(),
  status: row.status,
});

/** "AAAA-MM-DD HH:00" of an instant, in Brasília (fixed UTC-3). */
export function horaBrasilia(iso: string): string {
  const wall = new Date(Date.parse(iso) - 3 * HOUR_MS).toISOString();
  return `${wall.slice(0, 10)} ${wall.slice(11, 13)}:00`;
}

async function stepTypes(casaId: string, journeyId: string): Promise<Map<number, string>> {
  const { data, error } = await opsDb()
    .from("journey_steps")
    .select("position,step_type")
    .eq("journey_id", journeyId)
    .eq("tenant_id", casaId)
    .order("position");
  if (error) throw new Error(error.message);
  return new Map(
    ((data ?? []) as Row[]).map((row) => [Number(row.position), tipoEtapa(String(row.step_type))]),
  );
}

async function journeyNames(casaId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const part of chunks(Array.from(new Set(ids)))) {
    const { data, error } = await opsDb()
      .from("journeys")
      .select("id,name")
      .eq("tenant_id", casaId)
      .in("id", part);
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as Row[]) {
      out.set(String(row.id), String(row.name ?? "").trim());
    }
  }
  return out;
}

// ─── jornada_fila ───────────────────────────────────────────────────────────

export const jornadaFilaInput = z.object({ casa: casaInput, jornada: jornadaInput });

type EnrollmentQueueRow = {
  id: string;
  status: string;
  current_position: number;
  next_run_at: string | null;
  priority_paused_by_journey_id: string | null;
};

type EtapaFila = {
  posicao: number;
  tipo: string;
  ativos: number;
  esperando: number;
  segurados_por_prioridade: number;
  falhas: number;
};

/**
 * Balance holds among `candidates` (waiting, next send in the future): the
 * enrollment's latest step_deferred has reason `saldo_insuficiente` on its
 * current step — the same rule the express requeue uses for its reasons.
 * Read through journey_events' (enrollment_id, created_at) index.
 */
async function seguradosPorSaldo(candidates: EnrollmentQueueRow[]): Promise<number> {
  const position = new Map(candidates.map((row) => [row.id, Number(row.current_position)]));
  const latest = new Map<string, Row>();
  for (const part of chunks(candidates.map((row) => row.id))) {
    const { data, error } = await opsDb()
      .from("journey_events")
      .select("enrollment_id,detail,created_at")
      .in("enrollment_id", part)
      .eq("event_type", "step_deferred")
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as Row[]) {
      const id = String(row.enrollment_id);
      if (!latest.has(id)) latest.set(id, row);
    }
  }
  let held = 0;
  for (const [id, row] of latest) {
    const detail = (row.detail ?? {}) as Row;
    const step = detail.step_position == null ? position.get(id) : Number(detail.step_position);
    if (detail.reason === "saldo_insuficiente" && step === position.get(id)) held += 1;
  }
  return held;
}

/**
 * `jornada_fila`: the journey's open enrollments now, per step (active,
 * waiting, held by a higher-priority journey, failed), who holds them by
 * priority, balance holds, and the next sends of the coming 24 h by hour
 * (Brasília).
 */
export async function jornadaFila(
  identity: McpIdentity,
  args: z.input<typeof jornadaFilaInput>,
  now: Date = new Date(),
) {
  const data = jornadaFilaInput.parse(args);
  const { casa, jornada } = await casaDaJornada(identity, data.casa, data.jornada);
  const types = await stepTypes(casa.id, jornada.id);

  const rows: EnrollmentQueueRow[] = [];
  let parcial = false;
  for (let page = 0; ; page += 1) {
    if (page >= FILA_MAX_PAGES) {
      parcial = true;
      break;
    }
    const { data: chunk, error } = await opsDb()
      .from("journey_enrollments")
      .select("id,status,current_position,next_run_at,priority_paused_by_journey_id")
      .eq("tenant_id", casa.id)
      .eq("journey_id", jornada.id)
      .in("status", [...QUEUE_STATUSES])
      .order("id")
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...((chunk ?? []) as EnrollmentQueueRow[]));
    if ((chunk ?? []).length < PAGE) break;
  }

  const total = { ativos: 0, esperando: 0, segurados_por_prioridade: 0, falhas: 0 };
  const byStep = new Map<number, EtapaFila>();
  const byWinner = new Map<string, number>();
  const byHour = new Map<string, number>();
  const nowMs = now.getTime();
  let prontosAgora = 0;
  const waitingLater: EnrollmentQueueRow[] = [];
  for (const row of rows) {
    const position = Number(row.current_position);
    const step = byStep.get(position) ?? {
      posicao: position,
      tipo: types.get(position) ?? "fora das etapas atuais",
      ativos: 0,
      esperando: 0,
      segurados_por_prioridade: 0,
      falhas: 0,
    };
    const key =
      row.status === "active"
        ? "ativos"
        : row.status === "waiting"
          ? "esperando"
          : row.status === "paused_by_priority"
            ? "segurados_por_prioridade"
            : "falhas";
    step[key] += 1;
    total[key] += 1;
    byStep.set(position, step);

    if (row.status === "paused_by_priority" && row.priority_paused_by_journey_id) {
      const winner = row.priority_paused_by_journey_id;
      byWinner.set(winner, (byWinner.get(winner) ?? 0) + 1);
    }
    if ((row.status === "active" || row.status === "waiting") && row.next_run_at) {
      const at = Date.parse(row.next_run_at);
      if (at <= nowMs) prontosAgora += 1;
      else if (at < nowMs + 24 * HOUR_MS) {
        const hour = horaBrasilia(row.next_run_at);
        byHour.set(hour, (byHour.get(hour) ?? 0) + 1);
      }
      if (row.status === "waiting" && at > nowMs) waitingLater.push(row);
    }
  }

  // Balance holds retry on a short timer: the soonest waiting ones are checked first.
  waitingLater.sort((a, b) => String(a.next_run_at).localeCompare(String(b.next_run_at)));
  const checked = waitingLater.slice(0, SALDO_MAX_VERIFICADOS);
  const [names, saldo, wallet] = await Promise.all([
    journeyNames(casa.id, Array.from(byWinner.keys())),
    checked.length ? seguradosPorSaldo(checked) : Promise.resolve(0),
    opsDb().from("tenant_wallets").select("balance").eq("tenant_id", casa.id).maybeSingle(),
  ]);
  if (wallet.error) throw new Error(wallet.error.message);

  return {
    casa: casaResumo(casa),
    jornada: jornadaResumo(jornada),
    agora: { ...total, prontos_para_envio: prontosAgora },
    por_etapa: Array.from(byStep.values()).sort((a, b) => a.posicao - b.posicao),
    segurados_por_prioridade: Array.from(byWinner.entries())
      .map(([id, inscritos]) => ({
        jornada_que_venceu: { id, nome: names.get(id) ?? "outra jornada" },
        inscritos,
      }))
      .sort((a, b) => b.inscritos - a.inscritos),
    segurados_por_saldo: {
      inscritos: saldo,
      verificados: checked.length,
      amostra: waitingLater.length > checked.length,
      carteira_brl: wallet.data?.balance == null ? null : Number(wallet.data.balance),
    },
    proximos_envios_24h: Array.from(byHour.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hora, inscritos]) => ({ hora, inscritos })),
    parcial,
    observacao:
      "Fila lida agora. segurados_por_saldo: esperando porque a carteira da casa não cobre o envio; com amostra=true só os mais próximos de sair foram verificados. Horas em Brasília.",
  };
}

// ─── jornada_leads ──────────────────────────────────────────────────────────

const ENROLLMENT_STATUSES = [
  "active",
  "waiting",
  "paused_by_priority",
  "paused",
  "completed",
  "exited",
  "failed",
] as const;

export const LEADS_PADRAO = 50;
export const LEADS_MAX = 200;

export const jornadaLeadsInput = z.object({
  casa: casaInput,
  jornada: jornadaInput,
  status: z
    .enum(ENROLLMENT_STATUSES)
    .optional()
    .describe(
      "active (em andamento), waiting (aguardando a próxima etapa), paused_by_priority (segurada por outra jornada), paused, completed, exited (saiu) ou failed.",
    ),
  etapa: z.number().int().min(0).optional().describe("Posição da etapa (de jornada_detalhe)."),
  limite: z
    .number()
    .int()
    .min(1)
    .max(LEADS_MAX)
    .default(LEADS_PADRAO)
    .describe(`Máximo de leads (padrão ${LEADS_PADRAO}, máximo ${LEADS_MAX}).`),
});

type PlayerRow = {
  id: string;
  nome: string | null;
  telefone: string | null;
  player_external_id: string | null;
};

async function playersOf(casaId: string, ids: string[]): Promise<Map<string, PlayerRow>> {
  const out = new Map<string, PlayerRow>();
  for (const part of chunks(Array.from(new Set(ids)))) {
    const { data, error } = await opsDb()
      .from("players")
      .select("id,nome,telefone,player_external_id")
      .eq("tenant_id", casaId)
      .in("id", part);
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as PlayerRow[]) out.set(String(row.id), row);
  }
  return out;
}

/** `jornada_leads`: the journey's enrollments (newest first) with name and phone. */
export async function jornadaLeads(identity: McpIdentity, args: z.input<typeof jornadaLeadsInput>) {
  const data = jornadaLeadsInput.parse(args);
  const { casa, jornada } = await casaDaJornada(identity, data.casa, data.jornada);
  let query = opsDb()
    .from("journey_enrollments")
    .select(
      "id,player_id,status,current_position,entered_at,next_run_at,exit_reason,loop_iteration,is_holdout,priority_paused_by_journey_id",
    )
    .eq("tenant_id", casa.id)
    .eq("journey_id", jornada.id);
  if (data.status) query = query.eq("status", data.status);
  if (data.etapa !== undefined) query = query.eq("current_position", data.etapa);
  const { data: rows, error } = await query
    .order("entered_at", { ascending: false })
    .limit(data.limite + 1);
  if (error) throw new Error(error.message);
  const all = (rows ?? []) as Row[];
  const page = all.slice(0, data.limite);
  const [players, winners] = await Promise.all([
    playersOf(
      casa.id,
      page.map((row) => row.player_id).filter((id): id is string => typeof id === "string"),
    ),
    journeyNames(
      casa.id,
      page
        .map((row) => row.priority_paused_by_journey_id)
        .filter((id): id is string => typeof id === "string"),
    ),
  ]);
  return {
    casa: casaResumo(casa),
    jornada: jornadaResumo(jornada),
    leads: page.map((row) => {
      const player = row.player_id ? players.get(String(row.player_id)) : undefined;
      const status = String(row.status ?? "");
      const reason = row.exit_reason ? String(row.exit_reason) : null;
      const winner = row.priority_paused_by_journey_id
        ? String(row.priority_paused_by_journey_id)
        : null;
      return {
        inscricao: String(row.id),
        nome: player?.nome ?? null,
        telefone: player?.telefone ?? null,
        id_externo: player?.player_external_id ?? null,
        status,
        status_texto: ENROLLMENT_STATUS_LABELS[status] ?? status,
        etapa: Number(row.current_position ?? 0),
        entrou_em: row.entered_at ? String(row.entered_at) : null,
        proximo_envio: row.next_run_at ? String(row.next_run_at) : null,
        motivo_saida: reason,
        motivo_saida_texto: reason ? (EXIT_REASON_LABELS[reason] ?? reason) : null,
        volta: Number(row.loop_iteration ?? 0),
        holdout: row.is_holdout === true,
        segurada_por: winner ? { id: winner, nome: winners.get(winner) ?? "outra jornada" } : null,
      };
    }),
    truncado: all.length > data.limite,
  };
}

// ─── lead_jornadas ──────────────────────────────────────────────────────────

export const leadJornadasInput = z
  .object({
    casa: casaInput,
    telefone: z.string().trim().min(1).max(40).optional().describe("Telefone do lead (com DDD)."),
    id_externo: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe("Id do jogador na casa (id externo)."),
  })
  .refine((value) => !!value.telefone || !!value.id_externo, {
    message: "Informe o telefone ou o id_externo do lead.",
  });

const CANDIDATOS_MAX = 10;

/**
 * `lead_jornadas`: finds the lead in the house (phone normalized like
 * players.telefone, or the external id) and returns what the player page
 * shows (getPlayerJourneysFor). Several players with the same phone: returns
 * the candidates and asks for the external id.
 */
export async function leadJornadas(
  identity: McpIdentity,
  args: z.input<typeof leadJornadasInput>,
  now: Date = new Date(),
) {
  const data = leadJornadasInput.parse(args);
  const casa = await resolverCasa(identity, data.casa);
  let query = opsDb()
    .from("players")
    .select("id,nome,telefone,player_external_id")
    .eq("tenant_id", casa.id);
  if (data.id_externo) {
    query = query.eq("player_external_id", data.id_externo);
  } else {
    const phone = normalizePlayerPhone(data.telefone);
    if (!phone) throw new Error("Telefone inválido. Informe com DDD (ex.: 11987654321).");
    query = query.eq("telefone", phone);
  }
  const { data: rows, error } = await query.limit(CANDIDATOS_MAX + 1);
  if (error) throw new Error(error.message);
  const players = (rows ?? []) as PlayerRow[];
  if (!players.length) throw new Error("Lead não encontrado nesta casa.");
  if (players.length > 1) {
    return {
      casa: casaResumo(casa),
      lead: null,
      candidatos: players.slice(0, CANDIDATOS_MAX).map((player) => ({
        id_externo: player.player_external_id,
        nome: player.nome,
      })),
      mensagem:
        "Mais de um jogador com este telefone nesta casa. Chame de novo com o id_externo de um deles.",
    };
  }
  const player = players[0];
  const view = await getPlayerJourneysFor(casa.id, player.id, now);
  return {
    casa: casaResumo(casa),
    lead: { nome: player.nome, telefone: player.telefone, id_externo: player.player_external_id },
    jornadas: view.journeys.map((journey) => ({
      jornada: { id: journey.journeyId, nome: journey.journeyName },
      em_andamento: journey.open,
      status: journey.statusLabel,
      etapa: journey.stepLabel,
      proximo_envio: journey.nextRunAt,
      entrou_em: journey.enteredAt,
      terminou_em: journey.endedAt,
      motivo_saida: journey.exitLabel,
      holdout: journey.holdout,
      segurada_por: journey.pausedBy,
      volta: journey.loopIteration,
    })),
    mensagens_sms: {
      ultimas_24h: view.messages.last24h,
      ultimos_7_dias: view.messages.last7d,
      limite_24h: view.messages.limit24h,
      limite_7_dias: view.messages.limit7d,
      por_origem: view.messages.byOrigin.map((item) => ({
        origem: item.name,
        quantidade: item.count,
      })),
      ultima_em: view.messages.lastAt,
    },
  };
}
