/**
 * Envelope da plataforma Axio (Sorte Alta desde 2026-12-14):
 * `{ events: [{ id, type, tenant_id, occurred_at, data: { player_id, ... } }] }`.
 *
 * Cada evento vira o payload plano que `processWebhookEvent` já entende
 * (`event`, `event_id`, `occurred_at`, `data`), e o `evento` interno sai do
 * `type`, não da URL: a Axio manda o teste do botão para todas as URLs.
 */

export type AxioEvent = {
  id?: unknown;
  type?: unknown;
  tenant_id?: unknown;
  occurred_at?: unknown;
  data?: unknown;
};

export type AxioNormalized =
  | { kind: "event"; evento: string; payload: Record<string, unknown> }
  | { kind: "skip"; reason: "axio_test" | "tipo_desconhecido"; type: string | null };

const AXIO_TYPE_TO_EVENTO: Record<string, string> = {
  "player.registered": "cadastro",
  "player.login": "login",
  "player.logged_in": "login",
  "session.started": "login",
  "deposit.created": "deposito-pendente",
  "deposit.credited": "deposito-aprovado",
  "deposit.paid": "deposito-aprovado",
  "deposit.failed": "deposito-falhou",
  "deposit.expired": "deposito-falhou",
  "deposit.cancelled": "deposito-falhou",
  "deposit.canceled": "deposito-falhou",
  "withdrawal.requested": "saque-pendente",
  "withdrawal.approved": "saque-aprovado",
  "withdrawal.paid": "saque-concluido",
  "withdrawal.completed": "saque-concluido",
  "withdrawal.failed": "saque-falhou",
  "withdrawal.rejected": "saque-falhou",
  "withdrawal.cancelled": "saque-falhou",
  "withdrawal.canceled": "saque-falhou",
  "bonus.activated": "bonus-ativado",
  "cashback.paid": "cashback-pago",
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Eventos do envelope Axio, ou null quando o payload não é desse formato. */
export function axioEvents(payload: Record<string, unknown>): AxioEvent[] | null {
  const events = payload.events;
  if (!Array.isArray(events) || events.length === 0) return null;
  if (payload.data !== undefined || payload.user !== undefined) return null;
  return events.every((e) => Object.keys(asRecord(e)).length > 0 && text(asRecord(e).type))
    ? (events as AxioEvent[])
    : null;
}

export function normalizeAxioEvent(event: AxioEvent): AxioNormalized {
  const type = text(event.type) ?? null;
  if (type === "axio.test") return { kind: "skip", reason: "axio_test", type };
  const evento = type ? AXIO_TYPE_TO_EVENTO[type] : undefined;
  if (!evento) return { kind: "skip", reason: "tipo_desconhecido", type };

  const data = asRecord(event.data);
  const normalizedData: Record<string, unknown> = { ...data };
  // O mesmo `payment_id` aparece no pendente e no creditado.
  const paymentId = text(data.payment_id) ?? text(data.public_id);
  if (paymentId) normalizedData.transactionId = paymentId;
  if (typeof data.first_deposit === "boolean") normalizedData.isFtd = data.first_deposit;

  return {
    kind: "event",
    evento,
    payload: {
      event: type,
      event_id: text(event.id),
      occurred_at: text(event.occurred_at),
      axio_tenant_id: text(event.tenant_id),
      data: normalizedData,
    },
  };
}
