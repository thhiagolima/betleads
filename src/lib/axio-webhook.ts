/**
 * Envelope da plataforma Axio (Sorte Alta desde 2026-12-14):
 * `{ events: [{ id, type, tenant_id, occurred_at, data: { player_id, ... } }] }`.
 * Também chega um evento por chamada, sem o lote (`schema_version: 2`,
 * LaEleBet e ForrandoBet desde 2026-12-24), com o contato em
 * `player.profile`.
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
  player?: unknown;
};

export type AxioNormalized =
  | { kind: "event"; evento: string; payload: Record<string, unknown> }
  | { kind: "skip"; reason: "axio_test" | "tipo_desconhecido"; type: string | null };

const AXIO_TYPE_TO_EVENTO: Record<string, string> = {
  "player.registered": "cadastro",
  "player.login": "login",
  "player.logged_in": "login",
  "session.started": "login",
  "player.authenticated": "login",
  "deposit.created": "deposito-pendente",
  "deposit.pending": "deposito-pendente",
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
  if (isAxioSingleEvent(payload)) return [payload as AxioEvent];
  const events = payload.events;
  if (!Array.isArray(events) || events.length === 0) return null;
  if (payload.data !== undefined || payload.user !== undefined) return null;
  return events.every((e) => Object.keys(asRecord(e)).length > 0 && text(asRecord(e).type))
    ? (events as AxioEvent[])
    : null;
}

/** Evento avulso: `{ id, type, tenant_id, schema_version, data, player }`. */
function isAxioSingleEvent(payload: Record<string, unknown>): boolean {
  return (
    payload.events === undefined &&
    payload.user === undefined &&
    payload.schema_version !== undefined &&
    Boolean(text(payload.type)) &&
    Boolean(text(payload.tenant_id))
  );
}

/** UUIDv7 do player na Axio (o ID que a casa manda depois da migração). */
export const AXIO_PLAYER_ID_PATTERN =
  "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";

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
  // Evento avulso: o contato vem em `player.profile`, fora de `data`.
  const player = asRecord(event.player);
  const profile = asRecord(player.profile);
  if (!text(data.player_id) && text(player.player_id)) normalizedData.player_id = player.player_id;
  const contact: Record<string, unknown> = {
    name: profile.name,
    email: profile.email,
    phone: profile.phone,
    cpf: profile.cpf,
    birth_date: profile.date_of_birth,
  };
  for (const [key, value] of Object.entries(contact)) {
    if (text(value) && !text(normalizedData[key])) normalizedData[key] = value;
  }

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
