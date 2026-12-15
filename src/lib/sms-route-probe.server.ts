// Sonda da rota SMS ativa: a cada 30 min (cron
// 20261229100100_sms_route_probes_cron.sql) manda um SMS de controle para cada
// número cadastrado pelo super admin, pela conta padrão de SMS da plataforma
// (a rota ativa: Short Brasil ou Infobip — sms-route-active.server.ts). A
// resposta do provedor diz se há saldo; o callback diz se a rota entregou:
//   * Short Brasil: sms-webhook.ts → applyRouteProbeCallback;
//   * Infobip: /api/public/infobip/sms/events → applyInfobipProbeReports (a
//     chave da sonda, PROBE_KEY_PREFIX + código, vai como messageId).
// Não cobra nenhuma casa e não grava em sms_send_logs.

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { infobipSmsDeliveryStatus } from "@/lib/infobip-sms-callback.server";
import { requireBrazilianPhone } from "@/lib/phone-normalization";
import type { SmsAccount } from "@/lib/provider-accounts.server";
import { activeSmsRouteAccount, isMissingColumnError } from "@/lib/sms-route-active.server";

import {
  MAX_PROBE_PHONES,
  classifyProbeSend,
  computeProbeStatus,
  isProbeKey,
  newProbeCode,
  probeIdempotencyKey,
  probeMessage,
  type ProbeResult,
  type ProbeRoute,
  type ProbeRow,
  type ProbeStatus,
} from "./sms-route-probe";
import { smsRouteLabel, type SmsRouteProvider } from "./sms-route-label";

const db = () => supabaseAdmin as any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const PROBE_RETENTION_DAYS = 30;
const STATUS_WINDOW_MS = 24 * 3_600_000;

export type ProbeSettings = {
  enabled: boolean;
  phones: string[];
  updatedAt: string | null;
};

export type ProbeHistoryRow = ProbeRow & { message: string; callback_at: string | null };

export type ProbeOverview = {
  settings: ProbeSettings;
  status: ProbeStatus;
  accountLabel: string | null;
  /** Rota testada agora (a conta padrão de SMS da plataforma). */
  route: { provider: SmsRouteProvider; label: string; accountId: string | null };
  recent: ProbeHistoryRow[];
};

export async function loadProbeSettings(): Promise<ProbeSettings> {
  const { data, error } = await db()
    .from("sms_route_probe_settings")
    .select("enabled, phones, updated_at")
    .eq("id", true)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as { enabled: boolean; phones: string[] | null; updated_at: string } | null;
  return {
    enabled: row?.enabled === true,
    phones: row?.phones ?? [],
    updatedAt: row?.updated_at ?? null,
  };
}

/** Valida e normaliza a lista (+55…, sem repetidos). Lança com a mensagem para a tela. */
export function normalizeProbePhones(raw: string[]): string[] {
  const phones: string[] = [];
  for (const entry of raw) {
    if (!entry.trim()) continue;
    let phone: string;
    try {
      phone = requireBrazilianPhone(entry);
    } catch {
      throw new Error(`Número inválido: "${entry.trim()}". Informe DDD e número.`);
    }
    if (!phones.includes(phone)) phones.push(phone);
  }
  if (phones.length > MAX_PROBE_PHONES) {
    throw new Error(`No máximo ${MAX_PROBE_PHONES} números.`);
  }
  return phones;
}

export async function saveProbeSettings(
  input: { enabled: boolean; phones: string[] },
  userId: string,
): Promise<ProbeSettings> {
  const phones = normalizeProbePhones(input.phones);
  if (input.enabled && phones.length === 0) {
    throw new Error("Cadastre pelo menos um número para ligar o teste.");
  }
  const updatedAt = new Date().toISOString();
  const { error } = await db()
    .from("sms_route_probe_settings")
    .upsert(
      { id: true, enabled: input.enabled, phones, updated_at: updatedAt, updated_by: userId },
      { onConflict: "id" },
    );
  if (error) throw new Error(error.message);
  return { enabled: input.enabled, phones, updatedAt };
}

/** A rota ativa: a conta padrão de SMS da plataforma (Short Brasil ou Infobip). */
async function probeAccount(): Promise<SmsAccount> {
  return activeSmsRouteAccount();
}

function providerMessageIdFrom(body: unknown): string | null {
  if (Array.isArray(body)) {
    const id = (body[0] as Record<string, unknown> | undefined)?.external_id;
    return typeof id === "string" && id ? id : null;
  }
  if (!body || typeof body !== "object") return null;
  const id = (body as Record<string, unknown>).id;
  if (typeof id === "string" && id) return id;
  if (typeof id === "number") return String(id);
  return null;
}

type ProbeSend = {
  ok: boolean;
  httpStatus: number | null;
  body: unknown;
  errorSummary: string | null;
  accountReason: string | null;
  providerMessageId: string | null;
};

/** Um SMS de controle pela conta; nunca lança (o erro volta em errorSummary). */
async function sendProbe(
  account: SmsAccount,
  phone: string,
  message: string,
  idempotencyKey: string,
): Promise<ProbeSend> {
  try {
    if (account.provider === "infobip") {
      const { postInfobipSms } = await import("@/lib/infobip-sms.server");
      const r = await postInfobipSms(account, phone, message, idempotencyKey);
      return {
        ok: r.ok,
        httpStatus: r.status || null,
        body: r.body,
        errorSummary: r.ok ? null : r.errorSummary,
        accountReason: r.accountReason,
        providerMessageId: r.ok ? (r.providerMessageId ?? idempotencyKey) : null,
      };
    }
    const { postShortBrasilSingle, summarizeProviderError } = await import("@/lib/sms.functions");
    const r = await postShortBrasilSingle(account, phone, message, idempotencyKey);
    return {
      ok: r.ok,
      httpStatus: r.status,
      body: r.body,
      errorSummary: r.ok ? null : summarizeProviderError(r.status, r.body),
      accountReason: null,
      providerMessageId: r.ok ? providerMessageIdFrom(r.body) : null,
    };
  } catch (error) {
    return {
      ok: false,
      httpStatus: null,
      body: null,
      errorSummary: error instanceof Error ? error.message : String(error),
      accountReason: null,
      providerMessageId: null,
    };
  }
}

/** Grava a sonda; sem a coluna provider (migração 20261231104200 pendente), grava sem ela. */
async function insertProbe(row: Record<string, unknown>): Promise<void> {
  let { error } = await db().from("sms_route_probes").insert(row);
  if (error && isMissingColumnError(error)) {
    const legacy = { ...row };
    delete legacy.provider;
    ({ error } = await db().from("sms_route_probes").insert(legacy));
  }
  if (error) console.error("[sms-route-probe] insert failed", error.message);
}

export type ProbeRunResult = {
  skipped: "disabled" | "no_phones" | null;
  sent: number;
  results: ProbeResult[];
  /** Rota pela qual a rodada saiu (null = não enviou). */
  provider?: SmsRouteProvider | null;
};

/**
 * Uma rodada: um SMS por número, pela rota ativa. `force` (botão "Testar
 * agora") envia mesmo com a sonda desligada, desde que haja número cadastrado.
 */
export async function runSmsRouteProbe(
  now: Date,
  options: { force?: boolean } = {},
): Promise<ProbeRunResult> {
  const settings = await loadProbeSettings();
  if (settings.phones.length === 0) return { skipped: "no_phones", sent: 0, results: [] };
  if (!settings.enabled && !options.force) return { skipped: "disabled", sent: 0, results: [] };

  const account = await probeAccount();
  const roundId = crypto.randomUUID();
  // Modelo diferente a cada envio: parte de um ponto que anda com o relógio.
  const baseIndex = Math.floor(now.getTime() / (60_000 * 30));
  const results: ProbeResult[] = [];

  for (const [i, phone] of settings.phones.entries()) {
    const code = newProbeCode();
    const message = probeMessage(code, baseIndex + i, now);
    // Infobip: a chave leva o código e volta no callback como messageId.
    const idempotencyKey =
      account.provider === "infobip"
        ? probeIdempotencyKey(code, crypto.randomUUID())
        : crypto.randomUUID();
    const sent = await sendProbe(account, phone, message, idempotencyKey);
    const result = classifyProbeSend(sent.ok, sent.errorSummary, sent.accountReason);
    results.push(result);
    await insertProbe({
      round_id: roundId,
      probe_code: code,
      phone,
      message,
      provider_account_id: account.id,
      provider: account.provider,
      idempotency_key: idempotencyKey,
      sent_at: new Date().toISOString(),
      result,
      http_status: sent.httpStatus,
      error: sent.errorSummary,
      provider_message_id: sent.providerMessageId,
      provider_response: sent.body ?? null,
    });
  }

  const cutoff = new Date(now.getTime() - PROBE_RETENTION_DAYS * 86_400_000).toISOString();
  const { error: purgeError } = await db().from("sms_route_probes").delete().lt("sent_at", cutoff);
  if (purgeError) console.error("[sms-route-probe] purge failed", purgeError.message);

  return { skipped: null, sent: results.length, results, provider: account.provider };
}

const LEGACY_PROBE_COLUMNS =
  "round_id, probe_code, phone, message, sent_at, result, error, delivery_status, delivered_at, callback_at, provider_account_id";
const PROBE_COLUMNS = `${LEGACY_PROBE_COLUMNS}, provider`;

async function recentProbes(now: Date): Promise<ProbeHistoryRow[]> {
  const since = new Date(now.getTime() - STATUS_WINDOW_MS).toISOString();
  const query = (columns: string) =>
    db()
      .from("sms_route_probes")
      .select(columns)
      .gte("sent_at", since)
      .order("sent_at", { ascending: false })
      .limit(200);
  let { data, error } = await query(PROBE_COLUMNS);
  // Antes da migração 20261231104200: sem a coluna provider.
  if (error && isMissingColumnError(error)) ({ data, error } = await query(LEGACY_PROBE_COLUMNS));
  if (error) throw new Error(error.message);
  return (data ?? []) as ProbeHistoryRow[];
}

/** Rota ativa para o status; conta ilegível = Short Brasil sem conta (julga pelo provedor). */
async function probeRoute(): Promise<{ route: ProbeRoute; accountLabel: string | null }> {
  try {
    const account = await probeAccount();
    return {
      route: { provider: account.provider, accountId: account.id },
      accountLabel: account.label,
    };
  } catch (error) {
    console.error("[sms-route-probe] conta padrão de SMS ilegível", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { route: { provider: "short_brasil", accountId: null }, accountLabel: null };
  }
}

export async function loadProbeOverview(now: Date): Promise<ProbeOverview> {
  const [settings, rows, { route, accountLabel }] = await Promise.all([
    loadProbeSettings(),
    recentProbes(now),
    probeRoute(),
  ]);
  return {
    settings,
    status: computeProbeStatus(rows, settings.enabled, now, route),
    accountLabel,
    route: {
      provider: route.provider,
      label: smsRouteLabel(route.provider),
      accountId: route.accountId,
    },
    recent: rows.slice(0, 30),
  };
}

/** Status que a barra do topo usa (sem histórico). */
export async function loadProbeStatus(now: Date): Promise<ProbeStatus> {
  const settings = await loadProbeSettings();
  const { route } = await probeRoute();
  if (!settings.enabled) return computeProbeStatus([], false, now, route);
  return computeProbeStatus(await recentProbes(now), true, now, route);
}

/**
 * Último SMS de controle enviado por uma conta de SMS (para o cartão "Rota de
 * SMS"): resultado no envio e entrega. null = nenhum guardado (30 dias).
 */
export async function latestProbeFor(accountId: string): Promise<ProbeHistoryRow | null> {
  const query = (columns: string) =>
    db()
      .from("sms_route_probes")
      .select(columns)
      .eq("provider_account_id", accountId)
      .order("sent_at", { ascending: false })
      .limit(1);
  let { data, error } = await query(PROBE_COLUMNS);
  if (error && isMissingColumnError(error)) ({ data, error } = await query(LEGACY_PROBE_COLUMNS));
  if (error) throw new Error(error.message);
  return ((data ?? []) as ProbeHistoryRow[])[0] ?? null;
}

const FINAL = new Set(["delivered", "failed"]);

/**
 * Callback de um SMS de controle (Short Brasil pelo sms-webhook, Infobip por
 * applyInfobipProbeReports). Chamado só quando o callback não casou com
 * nenhum envio em sms_send_logs. Um status não final nunca sobrescreve um
 * final. Devolve true quando era uma sonda.
 */
export async function applyRouteProbeCallback(args: {
  providerMessageId: string | null;
  idempotencyKey: string | null;
  deliveryStatus: string;
  deliveredAt: string | null;
  error: string | null;
  payload: unknown;
}): Promise<boolean> {
  if (!args.providerMessageId && !args.idempotencyKey) return false;
  // Duas buscas simples (sem montar filtro `or` com texto vindo do callback).
  let data: unknown = null;
  for (const [column, value] of [
    ["provider_message_id", args.providerMessageId],
    ["idempotency_key", args.idempotencyKey],
  ] as const) {
    if (!value) continue;
    const found = await db()
      .from("sms_route_probes")
      .select("id, delivery_status")
      .eq(column, value)
      .limit(1);
    if (found.error) {
      console.error("[sms-route-probe] callback lookup failed", found.error.message);
      return false;
    }
    if (found.data?.length) {
      data = found.data;
      break;
    }
  }
  const probe = (data as Array<{ id: string; delivery_status: string | null }> | null)?.[0];
  if (!probe) return false;
  const isFinal = FINAL.has(args.deliveryStatus);
  if (!isFinal && probe.delivery_status && FINAL.has(probe.delivery_status)) return true;
  const patch: Record<string, unknown> = {
    delivery_status: args.deliveryStatus,
    last_callback: args.payload,
    callback_at: new Date().toISOString(),
  };
  if (args.deliveredAt) patch.delivered_at = args.deliveredAt;
  if (args.error) patch.error = args.error;
  const { error: updateError } = await db().from("sms_route_probes").update(patch).eq("id", probe.id);
  if (updateError) console.error("[sms-route-probe] callback update failed", updateError.message);
  return true;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** "2026-10-29T15:00:00.000+0000" (Infobip) -> ISO. */
function infobipDate(raw: unknown): string | null {
  const value = text(raw);
  if (!value) return null;
  const date = new Date(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Relatórios de um corpo de callback da Infobip que são de SMS de controle. */
export function infobipProbeReports(body: unknown): JsonRecord[] {
  const results = asRecord(body)?.results;
  return (Array.isArray(results) ? results : Array.isArray(body) ? body : [body])
    .map(asRecord)
    .filter((r): r is JsonRecord => r !== null)
    .filter((r) => isProbeKey(r.messageId) || isProbeKey(r.callbackData));
}

/**
 * Relatórios de entrega da Infobip que são de SMS de controle (chave com
 * PROBE_KEY_PREFIX em messageId/callbackData). O prefixo separa as sondas sem
 * consultar o banco: os relatórios dos envios das casas nunca chegam aqui.
 * Com `onlyMessageIds` (os relatórios que não casaram com envio das casas,
 * devolvidos por applyInfobipSmsReports), só esses. Devolve quantas sondas
 * foram atualizadas.
 */
export async function applyInfobipProbeReports(
  body: unknown,
  onlyMessageIds?: readonly string[],
): Promise<number> {
  const only = onlyMessageIds ? new Set(onlyMessageIds) : null;
  let applied = 0;
  for (const report of infobipProbeReports(body)) {
    if (only && !(typeof report.messageId === "string" && only.has(report.messageId))) continue;
    const messageId = isProbeKey(report.messageId) ? report.messageId : null;
    const callbackKey = isProbeKey(report.callbackData) ? report.callbackData : null;
    const deliveryStatus = infobipSmsDeliveryStatus(report);
    const status = asRecord(report.status);
    const error = asRecord(report.error);
    const matched = await applyRouteProbeCallback({
      providerMessageId: messageId,
      idempotencyKey: callbackKey ?? messageId,
      deliveryStatus,
      deliveredAt:
        deliveryStatus === "delivered"
          ? (infobipDate(report.doneAt) ?? new Date().toISOString())
          : null,
      error:
        deliveryStatus === "failed"
          ? (text(error?.description) ?? text(status?.description) ?? text(status?.name))
          : null,
      payload: report,
    });
    if (matched) applied++;
  }
  return applied;
}

/**
 * messageIds dos relatórios que não casaram com nenhum envio das casas (nem
 * foram ignorados pelo escopo), do retorno de applyInfobipSmsReports
 * (`unmatchedMessageIds`). null = o retorno não traz a lista (todos os
 * relatórios com chave de sonda valem).
 */
export function unmatchedMessageIdsOf(result: unknown): string[] | null {
  const ids = (result as { unmatchedMessageIds?: unknown } | null)?.unmatchedMessageIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : null;
}

/**
 * Quantos relatórios do corpo não casaram com envio das casas. Lido de forma
 * defensiva: sem contagens, 1 (tenta as sondas; o prefixo da chave filtra sem
 * consultar o banco).
 */
export function unmatchedReportCount(result: unknown): number {
  const ids = unmatchedMessageIdsOf(result);
  if (ids) return ids.length;
  const r = (result ?? {}) as { received?: unknown; matched?: unknown; ignored?: unknown };
  if (typeof r.received !== "number") return 1;
  const received = r.received;
  const matched = typeof r.matched === "number" ? r.matched : 0;
  const ignored = typeof r.ignored === "number" ? r.ignored : 0;
  return Math.max(0, received - matched - ignored);
}
