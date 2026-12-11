/* eslint-disable @typescript-eslint/no-explicit-any -- journey columns precede generated Supabase types. */
// Read cores of the journey screens (MCP de jornadas, spec
// docs/superpowers/specs/2026-12-11-mcp-jornadas-design.md §7.1). Each one
// takes the house explicitly instead of resolving the operational tenant, so
// the panel's server functions (journeys.functions.ts,
// player-journeys.functions.ts) and the MCP jornadas tools share the same
// code. Nothing here checks permission: the server function resolves the
// operational house, the MCP resolves it through resolverEscopoOps. Every
// query is filtered by that house (supabaseAdmin, explicit tenant_id).
import { supabaseAdmin } from "@/integrations/supabase/client.server";

import { getEffectivePrices, getReportUnitPrices } from "../billing/pricing.server";
import { DEAD_LEAD_THRESHOLD_DEFAULT } from "../dead-leads.shared";
import { previewJourneyActivation } from "../journey-activation-preview.server";
import { describePlayerJourneys, type PlayerEnrollment } from "../player-journeys";

const db = supabaseAdmin as unknown as {
  from: (table: string) => any;
  rpc: (
    name: string,
    params: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

// ─── getJourney ─────────────────────────────────────────────────────────────

export type JourneyMetricsView = {
  total: number;
  byStatus: Record<string, number>;
  exits: Record<string, number>;
  positions: Record<string, number>;
  recovered: number;
  sentByChannel: Record<string, number>;
  /** BRL: sends × the house's report unit prices. */
  cost: number;
  roi: number | null;
};

export type JourneyView = {
  journey: any;
  steps: any[];
  metrics: JourneyMetricsView;
};

/**
 * The journey (not deleted) of `tenantId`, its steps and its metrics since it
 * began (`journey_metrics`), with cost and ROI — what the editor shows.
 * Throws "Jornada não encontrada" when it is not this house's.
 */
export async function getJourneyFor(ctx: { tenantId: string }, id: string): Promise<JourneyView> {
  const { tenantId } = ctx;
  const { data: journey, error } = await db
    .from("journeys")
    .select("*")
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!journey) throw new Error("Jornada não encontrada");
  const { data: steps, error: stepsError } = await db
    .from("journey_steps")
    .select("*")
    .eq("journey_id", id)
    .eq("tenant_id", tenantId)
    .order("position");
  if (stepsError) throw new Error(stepsError.message);
  const { data: metricData, error: metricsError } = await db.rpc("journey_metrics", {
    p_tenant_id: tenantId,
    p_journey_id: id,
  });
  if (metricsError) throw new Error(metricsError.message);
  const aggregate = (metricData ?? {}) as {
    total?: number;
    byStatus?: Record<string, number>;
    exits?: Record<string, number>;
    positions?: Record<string, number>;
    recovered?: number;
    sentByChannel?: Record<string, number>;
  };
  const sentByChannel = aggregate.sentByChannel ?? {};
  const recovered = Number(aggregate.recovered ?? 0);
  const prices = await getReportUnitPrices(tenantId);
  // Voice is estimated as 1 block (30s) per call until PG3 ships real
  // per-call duration billing; voice_30s is the only price book has today.
  const cost =
    (sentByChannel.sms ?? 0) * prices.sms +
    (sentByChannel.email ?? 0) * prices.email +
    (sentByChannel.voice ?? 0) * prices.voice_30s;
  return {
    journey,
    steps: steps ?? [],
    metrics: {
      total: Number(aggregate.total ?? 0),
      byStatus: aggregate.byStatus ?? {},
      exits: aggregate.exits ?? {},
      positions: aggregate.positions ?? {},
      recovered,
      sentByChannel,
      cost,
      roi: cost > 0 ? recovered / cost : null,
    },
  };
}

// ─── Contact limits ─────────────────────────────────────────────────────────

export type JourneyContactLimitsView = {
  max24h: number | null;
  max7d: number | null;
  deadLeadEnabled: boolean;
  deadLeadThreshold: number;
};

export function deadLeadRule(
  row: { dead_lead_enabled?: boolean | null; dead_lead_threshold?: number | null } | null,
) {
  return {
    deadLeadEnabled: row?.dead_lead_enabled === true,
    deadLeadThreshold:
      row?.dead_lead_threshold == null
        ? DEAD_LEAD_THRESHOLD_DEFAULT
        : Number(row.dead_lead_threshold),
  };
}

/** The house's `journey_contact_limits` (null limits when it never saved any). */
export async function getJourneyContactLimitsFor(
  tenantId: string,
): Promise<JourneyContactLimitsView> {
  const { data, error } = await db
    .from("journey_contact_limits")
    .select("max_messages_24h,max_messages_7d,dead_lead_enabled,dead_lead_threshold")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw new Error("Não foi possível carregar os limites de contato.");
  return {
    max24h: data?.max_messages_24h == null ? null : Number(data.max_messages_24h),
    max7d: data?.max_messages_7d == null ? null : Number(data.max_messages_7d),
    ...deadLeadRule(data),
  };
}

// ─── Activation estimate ────────────────────────────────────────────────────

export type JourneyActivationEstimate = {
  supported: boolean;
  eligible: number | null;
  /** BRL per SMS segment (the house's effective price). */
  pricePerSms: number;
  firstSendCost: number | null;
  smsSteps: number;
  costPerPlayerPass: number;
};

/**
 * P3: impact of publishing the journey "including the current base" —
 * players that would enter now and the cost of their first message, priced
 * by SMS segments, plus the SMS cost of one full pass per player.
 */
export async function getJourneyActivationEstimateFor(
  tenantId: string,
  id: string,
): Promise<JourneyActivationEstimate> {
  let preview: Awaited<ReturnType<typeof previewJourneyActivation>>;
  try {
    preview = await previewJourneyActivation(id, tenantId);
  } catch {
    throw new Error("Não foi possível estimar o impacto da publicação.");
  }
  if (!preview) throw new Error("Jornada não encontrada.");
  const prices = await getEffectivePrices(tenantId);
  const price = prices.sms.unitPrice;
  const eligible = preview.eligible;
  return {
    supported: preview.supported,
    eligible,
    pricePerSms: price,
    firstSendCost: eligible == null ? null : eligible * price * preview.firstSmsSegments,
    smsSteps: preview.smsSteps,
    costPerPlayerPass: price * preview.segmentsPerPass,
  };
}

// ─── Player journeys ────────────────────────────────────────────────────────

const ACCEPTED_SMS = ["sent", "delivered", "enviado", "entregue"];

/**
 * Journeys of one player (P3): current journeys with step, next send and why
 * they are paused, recent exits in plain language, and messages received in
 * the last 7 days against the per-player limit. Every query is filtered by
 * `tenantId` (admin client), so a player of another house reads as empty.
 */
export async function getPlayerJourneysFor(tenantId: string, playerId: string, now = new Date()) {
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();

  const { data: enrollments, error } = await db
    .from("journey_enrollments")
    .select(
      "id,journey_id,status,current_position,next_run_at,entered_at,exited_at,completed_at,exit_reason,is_holdout,priority_paused_by_journey_id,loop_iteration",
    )
    .eq("tenant_id", tenantId)
    .eq("player_id", playerId)
    .order("entered_at", { ascending: false })
    .limit(40);
  if (error) throw new Error("Não foi possível carregar as jornadas do jogador.");
  const rows = (enrollments ?? []) as PlayerEnrollment[];

  const journeyIds = [
    ...new Set(
      rows.flatMap((row) =>
        [row.journey_id, row.priority_paused_by_journey_id].filter(Boolean),
      ) as string[],
    ),
  ];
  const [journeysResult, stepsResult, smsResult, limitsResult] = await Promise.all([
    journeyIds.length
      ? db.from("journeys").select("id,name").eq("tenant_id", tenantId).in("id", journeyIds)
      : { data: [] },
    journeyIds.length
      ? db
          .from("journey_steps")
          .select("journey_id,position,step_type")
          .eq("tenant_id", tenantId)
          .in("journey_id", journeyIds)
          .eq("is_enabled", true)
          .in("step_type", ["sms", "email", "voice"])
      : { data: [] },
    db
      .from("sms_send_logs")
      .select("trigger_name,created_at")
      .eq("tenant_id", tenantId)
      .eq("player_id", playerId)
      .in("status", ACCEPTED_SMS)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(200),
    db
      .from("journey_contact_limits")
      .select("max_messages_24h,max_messages_7d")
      .eq("tenant_id", tenantId)
      .maybeSingle(),
  ]);

  const journeys: Record<string, { name: string; sendPositions: number[] }> = {};
  for (const journey of (journeysResult.data ?? []) as Array<{ id: string; name: string }>)
    journeys[journey.id] = { name: journey.name, sendPositions: [] };
  for (const step of (stepsResult.data ?? []) as Array<{ journey_id: string; position: number }>)
    journeys[step.journey_id]?.sendPositions.push(step.position);
  for (const journey of Object.values(journeys)) journey.sendPositions.sort((a, b) => a - b);

  const sms = (smsResult.data ?? []) as Array<{
    trigger_name: string | null;
    created_at: string;
  }>;
  const dayAgo = now.getTime() - 86_400_000;
  const origin = (trigger: string | null) => {
    const value = trigger ?? "";
    if (value.startsWith("journey:")) return journeys[value.slice(8)]?.name ?? "Jornada";
    if (value.startsWith("campanha:"))
      return `Campanha ${value.replace(/^campanha:(.*):[^:]*$/, "$1")}`;
    return value.split(":")[0] || "Outro";
  };
  const byOrigin = new Map<string, number>();
  for (const message of sms)
    byOrigin.set(
      origin(message.trigger_name),
      (byOrigin.get(origin(message.trigger_name)) ?? 0) + 1,
    );

  return {
    journeys: describePlayerJourneys(rows, journeys),
    messages: {
      last24h: sms.filter((message) => Date.parse(message.created_at) >= dayAgo).length,
      last7d: sms.length,
      limit24h: (limitsResult.data?.max_messages_24h ?? null) as number | null,
      limit7d: (limitsResult.data?.max_messages_7d ?? null) as number | null,
      byOrigin: [...byOrigin.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count),
      lastAt: sms[0]?.created_at ?? null,
    },
  };
}
