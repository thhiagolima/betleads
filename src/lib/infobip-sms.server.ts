// Infobip SMS adapter (POST /sms/2/text/advanced), for houses whose SMS
// account is an Infobip account (docs/ESCOPO_PROVEDORES_POR_CASA_2026-10-28.md,
// Fase 4). postInfobipSms sends one message per request (journeys, manual
// sends); postInfobipSmsBulk sends a whole campaign batch in one request.
//
// Our idempotency key goes out as the message id and as callbackData, so the
// delivery report (/api/public/infobip/sms/events) finds the sms_send_logs
// row by provider_message_id and the tracked links by delivery key.

import { callbackTokenFor } from "./provider-callback-tokens.server";
import type { InfobipAccount } from "./provider-accounts.server";
import {
  fetchTextWithTimeout,
  isProviderRequestTimeout,
  requestTimeoutMsFor,
} from "./owned-account-isolation.server";
import {
  transportErrorKind,
  type ProviderAccountReason,
  type ProviderErrorKind,
} from "./rate-limit/transport-errors";

export type InfobipSmsResult = {
  ok: boolean;
  status: number;
  body: unknown;
  idempotencyKey: string;
  errorKind: ProviderErrorKind | null;
  providerAccountId: string | null;
  providerMessageId: string | null;
  /** The provider refused the ACCOUNT (auth / no credits): not the lead's fault. */
  accountReason: ProviderAccountReason | null;
  /** Operator-facing reason of a refusal. */
  errorSummary: string | null;
  /** No HTTP response within the request timeout (owned accounts: 8 s). */
  timedOut?: boolean;
};

/**
 * Minutes Infobip keeps trying to deliver a message (validityPeriod of
 * /sms/2/text/advanced, per message). Past it the SMS expires (EXPIRED report)
 * instead of reaching the lead hours later, out of context.
 */
export const INFOBIP_SMS_VALIDITY_MINUTES = 120;

/** Platform accounts; a house-owned account uses OWNED_ACCOUNT_REQUEST_TIMEOUT_MS. */
const REQUEST_TIMEOUT_MS = 15_000;
const NOT_SENT_MAX_ATTEMPTS = 3;

type InfobipStatus = {
  groupId?: number;
  groupName?: string;
  id?: number;
  name?: string;
  description?: string;
};

/**
 * Delivery-report URL. A house-owned account carries its own callback token
 * (provider-callback-tokens.server.ts), never the global one.
 */
async function notifyUrl(account: InfobipAccount): Promise<string | null> {
  const appUrl = process.env.PUBLIC_APP_URL?.trim().replace(/\/$/, "");
  const token = (await callbackTokenFor(account)) ?? infobipSmsCallbackToken();
  if (!appUrl || !token) return null;
  const url = new URL(`${appUrl}/api/public/infobip/sms/events`);
  url.searchParams.set("token", token);
  return url.toString();
}

/** Token of the SMS delivery-report webhook (falls back to the voice token, like e-mail). */
export function infobipSmsCallbackToken(): string | null {
  return (
    process.env.INFOBIP_SMS_CALLBACK_TOKEN?.trim() ||
    process.env.INFOBIP_VOICE_CALLBACK_TOKEN?.trim() ||
    null
  );
}

function parseBody(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { non_json: true, snippet: text.slice(0, 400) };
  }
}

function firstMessageStatus(body: unknown): {
  status: InfobipStatus | null;
  messageId: string | null;
} {
  const messages = (body as { messages?: unknown } | null)?.messages;
  const first = Array.isArray(messages)
    ? (messages[0] as Record<string, unknown> | undefined)
    : undefined;
  const status =
    first?.status && typeof first.status === "object" ? (first.status as InfobipStatus) : null;
  const messageId = typeof first?.messageId === "string" ? first.messageId : null;
  return { status, messageId };
}

function requestErrorText(body: unknown): string | null {
  const text = (body as { requestError?: { serviceException?: { text?: unknown } } } | null)
    ?.requestError?.serviceException?.text;
  return typeof text === "string" && text ? text : null;
}

/** Infobip rejection names that refuse the account itself, not the number. */
function accountReasonOf(
  httpStatus: number,
  status: InfobipStatus | null,
): ProviderAccountReason | null {
  if (httpStatus === 401 || httpStatus === 403) return "auth";
  if (httpStatus === 402) return "no_balance";
  const name = String(status?.name ?? "").toUpperCase();
  if (/NOT_ENOUGH_CREDITS|NO_CREDIT|INSUFFICIENT/.test(name)) return "no_balance";
  return null;
}

/**
 * Messages per bulk request: sendSmsBatch splits a larger batch into several
 * requests. Small enough for a fast answer (and a bounded blast radius on an
 * unknown outcome), large enough that a campaign tick of the 45 s budget sends
 * thousands.
 */
export const INFOBIP_SMS_BULK_MAX_MESSAGES = 500;

/**
 * Bulk request timeout (500 messages answer in a few seconds). Kept under the
 * 45 s campaign run budget so one stuck request never overruns the run; a
 * timeout is an unknown outcome (never resent, the delivery reports settle it).
 */
export const INFOBIP_SMS_BULK_TIMEOUT_MS = 30_000;

export type InfobipBulkMessage = {
  /** Digits only (E.164 without "+"). */
  to: string;
  text: string;
  /** Our idempotency key: goes out as messageId and callbackData. */
  key: string;
};

export type InfobipBulkCall =
  | { kind: "misconfigured"; error: string }
  | { kind: "transport"; errorKind: ProviderErrorKind; error: string; timedOut: boolean }
  | {
      kind: "response";
      status: number;
      body: unknown;
      /** Our keys Infobip accepted (PENDING); the message id is the key itself. */
      accepted: Set<string>;
      /** Our key -> reason, messages Infobip refused in the immediate answer. */
      rejected: Map<string, string>;
      /** The ACCOUNT was refused (auth / no credits): not the leads' fault. */
      accountReason: ProviderAccountReason | null;
      errorSummary: string;
      bulkId: string | null;
    };

/**
 * N personalised SMS through one Infobip account in ONE request (each
 * recipient its own message, text and messageId). No house guard, billing or
 * log: sendSmsBatch (sms-bulk.server.ts) owns those.
 */
export async function postInfobipSmsBulk(
  account: InfobipAccount,
  messages: InfobipBulkMessage[],
): Promise<InfobipBulkCall> {
  if (!account.baseUrl || !account.apiKey) {
    return { kind: "misconfigured", error: "Conta Infobip sem URL base ou API key" };
  }
  let reportUrl: string | null;
  try {
    reportUrl = await notifyUrl(account);
  } catch (error) {
    // Owned account without a readable callback token: nothing is sent.
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: "misconfigured", error: `Token de callback da conta indisponível: ${reason}` };
  }
  const payload = {
    messages: messages.map((m) => ({
      destinations: [{ to: m.to, messageId: m.key }],
      ...(account.smsFrom ? { from: account.smsFrom } : {}),
      text: m.text,
      validityPeriod: INFOBIP_SMS_VALIDITY_MINUTES,
      callbackData: m.key,
      ...(reportUrl ? { notifyUrl: reportUrl, notifyContentType: "application/json" } : {}),
    })),
  };

  let response: Response;
  let text: string;
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      ({ response, text } = await fetchTextWithTimeout(
        `${account.baseUrl}/sms/2/text/advanced`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `App ${account.apiKey}`,
          },
          body: JSON.stringify(payload),
        },
        INFOBIP_SMS_BULK_TIMEOUT_MS,
        `Infobip não respondeu em ${INFOBIP_SMS_BULK_TIMEOUT_MS / 1000}s`,
      ));
      break;
    } catch (error) {
      // B1: only a request that provably never left is retried.
      const errorKind = transportErrorKind(error);
      if (errorKind === "not_sent" && attempt < NOT_SENT_MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
        continue;
      }
      return {
        kind: "transport",
        errorKind,
        error: error instanceof Error ? error.message : String(error),
        timedOut: isProviderRequestTimeout(error),
      };
    }
  }

  const body = parseBody(text);
  const accepted = new Set<string>();
  const rejected = new Map<string, string>();
  let accountReason = accountReasonOf(response.status, null);
  const list = (body as { messages?: unknown } | null)?.messages;
  if (response.ok && Array.isArray(list)) {
    for (const entry of list) {
      const m = (entry ?? {}) as Record<string, unknown>;
      const messageId = typeof m.messageId === "string" ? m.messageId : null;
      if (!messageId) continue;
      const status = m.status && typeof m.status === "object" ? (m.status as InfobipStatus) : null;
      // Same rule as postInfobipSms: PENDING is accepted, anything else did not go out.
      if (status?.groupId === 1 || String(status?.groupName ?? "").toUpperCase() === "PENDING") {
        accepted.add(messageId);
        continue;
      }
      accountReason ??= accountReasonOf(response.status, status);
      rejected.set(
        messageId,
        `Infobip recusou o SMS: ${status?.description || status?.name || "sem detalhe"}`,
      );
    }
  }
  const detail = requestErrorText(body) || `HTTP ${response.status}`;
  const bulkId = (body as { bulkId?: unknown } | null)?.bulkId;
  return {
    kind: "response",
    status: response.status,
    body,
    accepted,
    rejected,
    accountReason,
    errorSummary:
      accountReason === "auth"
        ? `A Infobip recusou as credenciais da conta (${detail})`
        : accountReason === "no_balance"
          ? `Conta Infobip sem crédito (${detail})`
          : `Infobip recusou o lote: ${detail}`,
    bulkId: typeof bulkId === "string" ? bulkId : null,
  };
}

/** One SMS through one Infobip account (no house guard, billing or log: callers own those). */
export async function postInfobipSms(
  account: InfobipAccount,
  to: string,
  message: string,
  idempotencyKey: string = crypto.randomUUID(),
): Promise<InfobipSmsResult> {
  const base = {
    idempotencyKey,
    providerAccountId: account.id,
    providerMessageId: null,
    accountReason: null,
  };
  if (!account.baseUrl || !account.apiKey) {
    return {
      ...base,
      ok: false,
      status: 0,
      body: { error: "URL base ou API key da conta Infobip não configurada" },
      idempotencyKey: "",
      errorKind: "misconfigured",
      errorSummary: "Conta Infobip sem URL base ou API key",
    };
  }
  let reportUrl: string | null;
  try {
    reportUrl = await notifyUrl(account);
  } catch (error) {
    // Owned account without a readable callback token: nothing is sent (never
    // the global token for a house account).
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      ok: false,
      status: 0,
      body: { error: `Token de callback da conta indisponível: ${reason}` },
      errorKind: "misconfigured",
      errorSummary: "Token de callback da conta indisponível",
    };
  }
  const payload = {
    messages: [
      {
        destinations: [{ to: to.replace(/\D/g, ""), messageId: idempotencyKey }],
        ...(account.smsFrom ? { from: account.smsFrom } : {}),
        text: message,
        validityPeriod: INFOBIP_SMS_VALIDITY_MINUTES,
        callbackData: idempotencyKey,
        ...(reportUrl ? { notifyUrl: reportUrl, notifyContentType: "application/json" } : {}),
      },
    ],
  };

  const timeoutMs = requestTimeoutMsFor(account, REQUEST_TIMEOUT_MS);
  let response: Response;
  let text: string;
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      ({ response, text } = await fetchTextWithTimeout(
        `${account.baseUrl}/sms/2/text/advanced`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `App ${account.apiKey}`,
          },
          body: JSON.stringify(payload),
        },
        timeoutMs,
        `Infobip não respondeu em ${timeoutMs / 1000}s`,
      ));
      break;
    } catch (error) {
      // B1: only a request that provably never left is retried; a timeout or
      // reset may have been accepted (no request idempotency at Infobip).
      const errorKind = transportErrorKind(error);
      if (errorKind === "not_sent" && attempt < NOT_SENT_MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
        continue;
      }
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ...base,
        ok: false,
        status: 0,
        body: { error: reason, attempts: attempt },
        errorKind,
        errorSummary: `Sem resposta da Infobip: ${reason}`,
        timedOut: isProviderRequestTimeout(error),
      };
    }
  }

  const body = parseBody(text);
  const { status, messageId } = firstMessageStatus(body);
  // PENDING (group 1) is "accepted, waiting for the operator"; anything else
  // in the immediate answer (REJECTED, group 5) did not go out.
  const accepted =
    response.ok &&
    (status?.groupId === 1 || String(status?.groupName ?? "").toUpperCase() === "PENDING");
  if (accepted) {
    return {
      ...base,
      ok: true,
      status: response.status,
      body,
      errorKind: null,
      providerMessageId: messageId ?? idempotencyKey,
      errorSummary: null,
    };
  }
  const accountReason = accountReasonOf(response.status, status);
  const detail =
    status?.description || status?.name || requestErrorText(body) || `HTTP ${response.status}`;
  return {
    ...base,
    ok: false,
    status: response.status,
    body,
    errorKind: null,
    accountReason,
    errorSummary:
      accountReason === "auth"
        ? `A Infobip recusou as credenciais da conta (${detail})`
        : accountReason === "no_balance"
          ? `Conta Infobip sem crédito (${detail})`
          : `Infobip recusou o SMS: ${detail}`,
  };
}
