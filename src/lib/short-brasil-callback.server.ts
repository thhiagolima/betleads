import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Json } from "@/integrations/supabase/types";
import { ACCEPTED_SMS_STATUSES } from "@/lib/campaign-recipients.server";
import { payloadTooLargeResponse, readBodyLimited } from "@/lib/http-body.server";
import { likeKeyPrefixPattern } from "@/lib/sql-like";
import {
  ownedAccountIdsFor,
  resolveCallbackScope,
  scopeAllowsRow,
  touchCallbackReceived,
  type CallbackScope,
} from "@/lib/provider-callback-tokens.server";
import {
  SECRET_KEYS,
  describeCallbackBody,
  hasIdentity,
  parseSmsCallbackPayloads,
  type CallbackPayload,
} from "@/lib/sms-callback-parse";
import { applyRouteProbeCallback } from "@/lib/sms-route-probe.server";

// Callback Short Brasil SMS (rotas /api/public/sms-webhook e
// /api/public/sms-webhook/$token).
// URL cadastrada na Short Brasil (contas da plataforma, sem token):
//   https://seu-dominio.com/api/public/sms-webhook
// Conta própria da casa: o token da conta vai no caminho, nunca na query
//   https://seu-dominio.com/api/public/sms-webhook/<token da conta>
// (com ?token= a Short Brasil não manda id nem status; ver abaixo).
//
// Com ?token= na URL a Short Brasil devolvia só {"lote":[{"token":...}]}, sem
// id nem status (2026-11-07), então o token deixou de ser obrigatório. Um token
// enviado ainda precisa estar certo; sem token (escopo "unauthenticated"), a
// chamada só atualiza envios existentes que a plataforma poderia atualizar,
// nunca envio de conta com dono, nunca cria linha "callback-orphan" e nunca
// usa a chave do payload em link_dispatches.
//
// Conta própria da casa (provider_accounts.owner_tenant_id): o token é o da
// conta (provider-callback-tokens.server.ts), no caminho da URL configurada no
// painel da Short Brasil daquela conta. O token da conta só mexe nos envios dela; o global
// nunca mexe em envio de conta com dono (o callback é aceito e ignorado).
//
// A Short Brasil envia callbacks Single via HTTP/GET e pode enviar callbacks
// Bulk em JSON com { lote: [...] }. Sempre respondemos 200 depois da
// autenticacao para evitar retentativas em loop; erros internos ficam nos logs.

/**
 * A bulk lote carries up to ~1,000 statuses of ~200 bytes (2026-11-13), so
 * the callback cannot use a tiny limit; 2 MB leaves 10x headroom and still
 * stops abusive bodies before saveRawCallback stores them (ENG-05).
 */
export const SHORT_BRASIL_CALLBACK_MAX_BODY_BYTES = 2 * 1024 * 1024;

export const SHORT_BRASIL_CALLBACK_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-webhook-secret, x-cron-secret",
  "Access-Control-Max-Age": "86400",
} as const;

function extractToken(request: Request): string | null {
  const url = new URL(request.url);
  const queryToken =
    url.searchParams.get("token") ??
    url.searchParams.get("secret") ??
    url.searchParams.get("webhook_secret");
  if (queryToken) return queryToken.trim();

  const auth = request.headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const headerToken =
    request.headers.get("x-webhook-secret") ?? request.headers.get("x-cron-secret");
  return headerToken ? headerToken.trim() : null;
}

const unauthorized = () => ({
  response: Response.json(
    { ok: false, error: "unauthorized" },
    { status: 401, headers: SHORT_BRASIL_CALLBACK_CORS },
  ),
});

async function authorizeCallback(
  request: Request,
  pathToken: string | undefined,
): Promise<{ scope: CallbackScope } | { response: Response }> {
  const expected = process.env.SHORT_BRASIL_WEBHOOK_SECRET;
  if (pathToken !== undefined) {
    // /sms-webhook/$token: the path token decides alone; a bad one is 401.
    const scope = await resolveCallbackScope(pathToken, expected);
    return scope ? { scope } : unauthorized();
  }
  const token = extractToken(request);
  if (!token) return { scope: { kind: "unauthenticated" } };
  const scope = await resolveCallbackScope(token, expected);
  if (scope) return { scope };
  if (!expected) {
    return {
      response: Response.json(
        { ok: false, error: "SHORT_BRASIL_WEBHOOK_SECRET not configured" },
        { status: 500, headers: SHORT_BRASIL_CALLBACK_CORS },
      ),
    };
  }
  return unauthorized();
}

type CallbackFilter = { scope: CallbackScope; ownedAccountIds: ReadonlySet<string> };

type SendLogRef = {
  id: string;
  provider_account_id: string | null;
  idempotency_key?: string | null;
};

function allowed(filter: CallbackFilter, row: SendLogRef): boolean {
  return scopeAllowsRow(filter.scope, row.provider_account_id ?? null, filter.ownedAccountIds);
}

function pickStr(obj: CallbackPayload, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number") return String(v);
  }
  return null;
}

function normalizeShortBrasilStatus(payload: CallbackPayload): string {
  const confirmation = pickStr(payload, "confirmacaoDescricao", "statusConfirmacao");
  if (confirmation) {
    const s = confirmation.toUpperCase();
    if (s === "4" || s === "CONFIRMADO") return "delivered";
    if (s === "5" || s === "NAO_ENTREGUE" || s === "NÃO_ENTREGUE") return "failed";
    if (s === "AGUARDANDO") return "sent";
  }

  const carrier = pickStr(payload, "statusDescricao", "statusOperadora");
  if (carrier) {
    const s = carrier.toUpperCase();
    if (s === "3" || s === "REJEITADA" || s === "DESCONHECIDO") return "failed";
    if (s === "2" || s === "AGENDADA" || s === "ENCAMINHADA" || s === "ENVIADA") {
      return "sent";
    }
  }

  if (pickStr(payload, "resposta", "respostaDescricao", "respostaData")) return "replied";

  const generic = pickStr(payload, "status", "state", "event");
  if (!generic) return "unknown";
  const s = generic.toLowerCase();
  if (["delivered", "entregue", "delivrd", "received"].includes(s)) return "delivered";
  if (["failed", "falhou", "error", "undelivered", "rejected"].includes(s)) return "failed";
  if (["sent", "enviado", "queued", "accepted", "pending"].includes(s)) return "sent";
  return s;
}

function parseShortBrasilDate(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const br = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  const date = br
    ? new Date(`${br[1]}-${br[2]}-${br[3]}T${br[4]}:${br[5]}:${br[6]}-03:00`)
    : new Date(trimmed);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

const FINAL_DELIVERY_STATUSES = ["delivered", "failed"];
// `not.in` alone skips rows whose delivery_status is still null.
const NOT_FINAL_FILTER = "delivery_status.is.null,delivery_status.not.in.(delivered,failed)";

function deliveredAtFor(status: string, payload: CallbackPayload): string | null {
  if (status !== "delivered" && status !== "replied") return null;
  return (
    parseShortBrasilDate(
      pickStr(
        payload,
        "confirmacaoData",
        "respostaData",
        "statusData",
        "delivered_at",
        "deliveredAt",
        "timestamp",
        "date",
      ),
    ) ?? new Date().toISOString()
  );
}

let lastUnrecognizedLogAt = 0;

/** Logs the shape (never the values) of a callback we could not read. */
function logUnrecognizedShape(request: Request, payloads: CallbackPayload[], bodyText: string) {
  const now = Date.now();
  if (now - lastUnrecognizedLogAt < 60_000) return;
  lastUnrecognizedLogAt = now;
  const url = new URL(request.url);
  console.warn("[sms-webhook] callback without identifiable fields", {
    method: request.method,
    contentType: request.headers.get("content-type"),
    queryKeys: [...url.searchParams.keys()].filter((key) => !SECRET_KEYS.has(key)),
    payloadKeys: payloads.map((payload) => Object.keys(payload).slice(0, 20)),
    body: describeCallbackBody(bodyText),
  });
}

/**
 * Applies one callback to the send log the scope allows. "ignored": the
 * message belongs to another account (or, for an account token, to nothing
 * of its own) — acknowledged, never applied.
 */
async function updateFromPayload(
  payload: CallbackPayload,
  filter: CallbackFilter,
): Promise<"matched" | "unmatched" | "ignored"> {
  const providerMessageId = pickStr(payload, "id", "message_id", "messageId", "sms_id", "smsId");
  const idempotencyKey = pickStr(payload, "parceiroId", "idempotency_key", "idempotencyKey");
  const status = normalizeShortBrasilStatus(payload);
  const deliveredAt = deliveredAtFor(status, payload);
  const errorMsg =
    status === "failed"
      ? pickStr(
          payload,
          "confirmacaoDescricao",
          "statusDescricao",
          "error",
          "error_message",
          "reason",
        )
      : null;

  const patch: {
    delivery_status: string;
    last_callback: Json;
    delivered_at?: string;
    error?: string | null;
  } = {
    delivery_status: status === "replied" ? "delivered" : status,
    last_callback: payload as Json,
  };
  if (deliveredAt) patch.delivered_at = deliveredAt;
  if (errorMsg) patch.error = errorMsg;

  // Short Brasil sends the carrier's ENVIADA alongside CONFIRMADO/NAO_ENTREGUE,
  // often after it in the same batch (2026-11-08). A non-final status must
  // never overwrite a final one, or delivered/failed sends fall back to "sent".
  const isFinal = FINAL_DELIVERY_STATUSES.includes(patch.delivery_status);
  const updateLog = () => {
    const query = supabaseAdmin.from("sms_send_logs").update(patch);
    return isFinal ? query : query.or(NOT_FINAL_FILTER);
  };

  let matched = false;
  // Delivery keys of the rows actually updated: the only keys that may reach
  // link_dispatches (never the payload's own key once a row matched).
  const matchedKeys = new Set<string>();
  if (providerMessageId) {
    const { data: rows } = await supabaseAdmin
      .from("sms_send_logs")
      .select("id, provider_account_id, idempotency_key")
      .eq("provider_message_id", providerMessageId);
    const found = (rows ?? []) as SendLogRef[];
    const allowedRows = found.filter((row) => allowed(filter, row));
    const allowedIds = allowedRows.map((row) => row.id);
    if (found.length > 0 && allowedIds.length === 0) return "ignored";
    if (allowedIds.length > 0) {
      // A row already final is still this send (matched, never an orphan).
      await updateLog().in("id", allowedIds);
      matched = true;
      for (const row of allowedRows) if (row.idempotency_key) matchedKeys.add(row.idempotency_key);
    }
  }
  if (!matched && idempotencyKey) {
    // A delivery key can have older 'error' rows (refunded attempts) besides
    // the accepted one: update only the most recent accepted row.
    const { data: candidates } = await supabaseAdmin
      .from("sms_send_logs")
      .select("id, provider_account_id, idempotency_key")
      .eq("idempotency_key", idempotencyKey)
      .in("status", ACCEPTED_SMS_STATUSES)
      .order("created_at", { ascending: false })
      .limit(1);
    const target = (candidates?.[0] ?? null) as SendLogRef | null;
    if (target && !allowed(filter, target)) return "ignored";
    if (target) {
      await updateLog().eq("id", target.id);
      // A send that timed out has no provider id yet: this one proves the SMS
      // left, so it stays charged (refundTimedOutSmsWithoutProviderId).
      if (providerMessageId) {
        await supabaseAdmin
          .from("sms_send_logs")
          .update({ provider_message_id: providerMessageId })
          .eq("id", target.id)
          .is("provider_message_id", null);
      }
      matched = true;
      if (target.idempotency_key) matchedKeys.add(target.idempotency_key);
    }
  }
  // An account token only ever acts on its own send.
  if (!matched && filter.scope.kind === "account") return "ignored";

  // SMS de controle da sonda da rota (não fica em sms_send_logs; sai sempre
  // pela conta da plataforma, nunca por conta própria de casa).
  if (
    !matched &&
    (await applyRouteProbeCallback({
      providerMessageId,
      idempotencyKey,
      deliveryStatus: patch.delivery_status,
      deliveredAt: deliveredAt ?? null,
      error: errorMsg,
      payload,
    }))
  ) {
    return "matched";
  }

  // A dispatch uses `${sms_log.idempotency_key}:position`; this carries the
  // provider's confirmed delivery back to the conversion report without ever
  // treating accepted/sent as delivered. A matched row's own key only; with
  // no row (authenticated platform scope only, as before) the payload's key,
  // wildcards escaped so it can never match other deliveries.
  const linkKeys = matched
    ? [...matchedKeys]
    : idempotencyKey && filter.scope.kind === "platform"
      ? [idempotencyKey]
      : [];
  if (["delivered", "failed"].includes(patch.delivery_status)) {
    for (const key of linkKeys) {
      const pattern = likeKeyPrefixPattern(key);
      if (!pattern) continue;
      await (supabaseAdmin as any)
        .from("link_dispatches")
        .update({ delivery_status: patch.delivery_status, delivered_at: deliveredAt })
        .like("idempotency_key", pattern);
    }
  }

  // A caller without a token can only touch sends that already exist.
  if (!matched && filter.scope.kind === "platform") {
    // Authenticated platform scope only (an account scope returned above).
    await supabaseAdmin.from("sms_send_logs").insert({
      to_phone: pickStr(payload, "celular", "to", "phone", "destination") ?? "unknown",
      content: pickStr(payload, "mensagem") ?? "(callback sem envio correspondente)",
      status: status === "failed" ? "error" : "sent",
      provider: "short-brasil",
      provider_response: payload as Json,
      error: errorMsg,
      provider_message_id: providerMessageId,
      idempotency_key: idempotencyKey,
      delivery_status: status === "replied" ? "delivered" : status,
      delivered_at: deliveredAt,
      last_callback: payload as Json,
      trigger_name: "callback-orphan",
    });
  }
  return matched ? "matched" : "unmatched";
}

const CALLBACK_CONCURRENCY = 10;

function messageKey(payload: CallbackPayload, index: number): string {
  const id = pickStr(payload, "id", "message_id", "messageId", "sms_id", "smsId");
  if (id) return `id:${id}`;
  const key = pickStr(payload, "parceiroId", "idempotency_key", "idempotencyKey");
  return key ? `key:${key}` : `row:${index}`;
}

/**
 * Runs `apply` over the payloads with at most `concurrency` messages in
 * flight; payloads of the same message run one after another, in order.
 */
export async function forEachMessageGroup(
  payloads: CallbackPayload[],
  concurrency: number,
  apply: (payload: CallbackPayload) => Promise<void>,
): Promise<void> {
  const groups = new Map<string, CallbackPayload[]>();
  payloads.forEach((payload, index) => {
    const key = messageKey(payload, index);
    const group = groups.get(key);
    if (group) group.push(payload);
    else groups.set(key, [payload]);
  });
  const queue = [...groups.values()];
  const worker = async () => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      for (const payload of group) await apply(payload);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
}

/**
 * Stores the request as received (body byte for byte) before any parsing, so
 * the provider's real format can be read from sms_callback_raw. Only our own
 * auth parameter leaves the query string. Never blocks the callback.
 */
async function saveRawCallback(request: Request, body: string): Promise<number | null> {
  try {
    const url = new URL(request.url);
    const query = new URLSearchParams(url.search);
    for (const key of SECRET_KEYS) query.delete(key);
    const { data, error } = await (supabaseAdmin as any)
      .from("sms_callback_raw")
      .insert({
        method: request.method,
        content_type: request.headers.get("content-type"),
        user_agent: request.headers.get("user-agent"),
        query_string: query.toString(),
        body,
      })
      .select("id")
      .single();
    if (error) throw error;
    return data?.id ?? null;
  } catch (err) {
    console.error("[sms-webhook] raw callback not saved:", err);
    return null;
  }
}

function withoutContentLength(headers: Headers): Headers {
  const copy = new Headers(headers);
  copy.delete("content-length");
  return copy;
}

/**
 * Handles one Short Brasil callback. `pathToken` comes from
 * /api/public/sms-webhook/$token (house-owned accounts); without it the token
 * is read from the query/headers, and no token at all is the
 * "unauthenticated" scope.
 */
export async function handleShortBrasilCallback(
  request: Request,
  pathToken?: string,
): Promise<Response> {
  const auth = await authorizeCallback(request, pathToken);
  if ("response" in auth) return auth.response;
  const { scope } = auth;

  let processed = 0;
  let matched = 0;
  let ignored = 0;
  let unidentified = 0;
  let rawId: number | null = null;
  let rawBody = "";
  if (request.method !== "GET") {
    const body = await readBodyLimited(request, SHORT_BRASIL_CALLBACK_MAX_BODY_BYTES);
    if (!body.ok && body.reason === "too_large") {
      return payloadTooLargeResponse(body.limit, SHORT_BRASIL_CALLBACK_CORS);
    }
    // A broken stream used to fail inside the try below: same outcome, an
    // empty lote acknowledged with 200.
    if (body.ok) rawBody = body.text;
    else console.error("[sms-webhook] body not read:", body.error);
  }
  try {
    rawId = await saveRawCallback(request, rawBody);
    const filter: CallbackFilter = { scope, ownedAccountIds: await ownedAccountIdsFor(scope) };
    let bodyText = "";
    // The body stream is consumed: the parser gets a copy carrying the text.
    const parseRequest =
      request.method === "GET"
        ? request
        : new Request(request.url, {
            method: request.method,
            headers: withoutContentLength(request.headers),
            body: rawBody,
          });
    const payloads = await parseSmsCallbackPayloads(parseRequest, (text) => {
      bodyText = text;
    });
    const identified: CallbackPayload[] = [];
    for (const payload of payloads) {
      // Without any id there is nothing to match or keep: recording it only
      // created ~180k empty "callback-orphan" rows per day.
      if (!payload || !hasIdentity(payload)) {
        unidentified++;
        continue;
      }
      identified.push(payload);
    }
    processed = identified.length;
    // A bulk lote carries up to ~1,000 statuses (2026-11-13). One by one, at
    // 3–5 round trips each, it ran for minutes and nginx cut it at 60 s.
    // Different messages run in parallel; statuses of the same message stay
    // in lote order (ENVIADA vs CONFIRMADO, orphan insert).
    await forEachMessageGroup(identified, CALLBACK_CONCURRENCY, async (payload) => {
      const outcome = await updateFromPayload(payload, filter);
      if (outcome === "matched") matched++;
      else if (outcome === "ignored") ignored++;
    });
    if (unidentified > 0) logUnrecognizedShape(request, payloads, bodyText);
  } catch (err) {
    console.error("sms-webhook handler error:", err);
  }
  // last_callback_at means "a callback reached one of this account's sends",
  // never just "someone hit the URL" (an empty lote is not proof).
  if (scope.kind === "account" && matched > 0) await touchCallbackReceived(scope.accountId);
  if (rawId !== null) {
    try {
      const { error } = await (supabaseAdmin as any)
        .from("sms_callback_raw")
        .update({ processed, matched, unidentified })
        .eq("id", rawId);
      if (error) throw error;
    } catch (err) {
      console.error("[sms-webhook] raw callback result not saved:", err);
    }
  }

  return Response.json(
    { received: true, processed, matched, ignored, unidentified },
    { status: 200, headers: SHORT_BRASIL_CALLBACK_CORS },
  );
}
