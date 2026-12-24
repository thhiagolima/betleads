import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("./conversion-attribution.server", () => ({
  attributeFromLastFirstPartyClick: vi.fn(async () => undefined),
}));
vi.mock("./journey-scanner.server", () => ({
  enrollPlayerOnEvent: vi.fn(async () => undefined),
  eventEntryTriggers: () => [],
}));

import { attributeFromLastFirstPartyClick } from "./conversion-attribution.server";
import { axioEvents, normalizeAxioEvent } from "./axio-webhook";
import { processWebhookEvent, recadastroNewIdPattern } from "./webhook-process.server";

type Op = {
  table: string;
  op: "select" | "insert" | "update" | "upsert" | "delete";
  payload?: Record<string, unknown>;
  filters: Array<[string, ...unknown[]]>;
};
type Result = { data?: unknown; error?: unknown };

function fakeSupabase(handler: (op: Op) => Result | undefined) {
  const ops: Op[] = [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const from = (table: string) => {
    const op: Op = { table, op: "select", filters: [] };
    let registered = false;
    const resolve = (): Result => {
      if (!registered) {
        ops.push(op);
        registered = true;
      }
      return { data: null, error: null, ...(handler(op) ?? {}) };
    };
    const builder: Record<string, unknown> = {};
    for (const m of ["insert", "update", "upsert", "delete"] as const) {
      builder[m] = (payload?: Record<string, unknown>) => {
        op.op = m;
        op.payload = payload;
        return builder;
      };
    }
    builder.select = () => builder;
    for (const f of ["eq", "neq", "in", "is", "lt", "lte", "gt", "gte", "order", "limit"]) {
      builder[f] = (...args: unknown[]) => {
        op.filters.push([f, ...args]);
        return builder;
      };
    }
    builder.single = async () => resolve();
    builder.maybeSingle = async () => resolve();
    builder.then = (ok: (v: Result) => unknown, ko: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(ok, ko);
    return builder;
  };
  const sb = {
    from,
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return { data: name === "claim_webhook_event" ? true : null, error: null };
    }),
  };
  return { sb: sb as unknown as SupabaseClient, ops, rpcCalls };
}

const TENANT = "00000000-0000-0000-0000-00000000000c";
const AXIO_TENANT = "01a26a84-9e57-7d5f-9777-aec0ca90d87d";
const PLAYER = "01a26c71-8d23-7ba0-aa6c-483830c581a9";
const PAYMENT = "01a27554-5b06-7a08-bdb5-95b7c68996b0";

const credited = (id = "01a27554-aaaa-7000-8000-000000000001") => ({
  id,
  type: "deposit.credited",
  tenant_id: AXIO_TENANT,
  occurred_at: "2026-12-14T16:13:45Z",
  data: {
    amount: "30.00",
    method: "pix",
    currency: "BRL",
    player_id: PLAYER,
    public_id: "01a27554-5830-7c48-8bbe-bbe45540fd69",
    payment_id: PAYMENT,
    first_deposit: true,
  },
});

function setup() {
  let logSeq = 0;
  return fakeSupabase((op) => {
    if (op.table === "webhook_logs" && op.op === "insert")
      return { data: { id: `log-${++logSeq}` } };
    if (op.table === "players" && op.op === "select") return { data: { id: "player-1" } };
    if (op.table === "financial_webhook_attempts" && op.op === "insert") {
      return { data: { id: "attempt-1" } };
    }
    return undefined;
  });
}

afterEach(() => vi.clearAllMocks());

describe("envelope Axio `{ events: [...] }` (Sorte Alta)", () => {
  it("normaliza o tipo: o teste do botão vai para todas as URLs e é ignorado", () => {
    expect(normalizeAxioEvent({ id: "x", type: "axio.test", data: {} })).toEqual({
      kind: "skip",
      reason: "axio_test",
      type: "axio.test",
    });
    expect(normalizeAxioEvent({ type: "player.something" })).toMatchObject({
      kind: "skip",
      reason: "tipo_desconhecido",
    });
    expect(normalizeAxioEvent({ type: "withdrawal.requested", data: {} })).toMatchObject({
      evento: "saque-pendente",
    });
    expect(axioEvents({ events: [] })).toBeNull();
    expect(axioEvents({ user: { id: 1 }, events: [{ type: "x" }] })).toBeNull();
  });

  it("registra o depósito creditado pelo player_id, payment_id e first_deposit", async () => {
    const { sb, ops, rpcCalls } = setup();
    const raw = { events: [credited()] };
    // A URL da casa diz "deposito-pendente", mas quem manda é o `type`.
    const res = await processWebhookEvent(sb, TENANT, "deposito-pendente", raw);
    expect(await res.json()).toMatchObject({ ok: true, evento: "deposito-aprovado" });

    const lookup = ops.find((o) => o.table === "players" && o.op === "select");
    expect(lookup?.filters).toContainEqual(["eq", "player_external_id", PLAYER]);
    const financial = rpcCalls.find((c) => c.name === "record_financial_webhook_event");
    expect(financial?.args).toMatchObject({
      p_kind: "deposit",
      p_status: "aprovado",
      p_external_id: PAYMENT,
      p_event_id: "01a27554-aaaa-7000-8000-000000000001",
      p_amount: 30,
      p_method: "pix",
      p_event_at: "2026-12-14T16:13:45.000Z",
    });
    expect(attributeFromLastFirstPartyClick).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "deposit_approved", isFtd: true, monetaryValue: 30 }),
    );
    // Um log só, e o que fica gravado é o formato da casa (o replay relê `events`).
    expect(ops.filter((o) => o.table === "webhook_logs" && o.op === "insert")).toHaveLength(1);
    for (const update of ops.filter((o) => o.table === "webhook_logs" && o.op === "update")) {
      const payload = update.payload?.payload as Record<string, unknown> | undefined;
      if (payload) expect(payload.events).toEqual(raw.events);
    }
  });

  it("marca o teste do botão como ignorado sem procurar player", async () => {
    const { sb, ops } = setup();
    const res = await processWebhookEvent(sb, TENANT, "cadastro", {
      events: [{ id: "t", type: "axio.test", tenant_id: AXIO_TENANT, data: {} }],
    });
    expect(await res.json()).toMatchObject({ ok: true, ignored: true, reason: "axio_test" });
    expect(ops.some((o) => o.table === "players")).toBe(false);
    const update = ops.find((o) => o.table === "webhook_logs" && o.op === "update");
    expect(update?.payload?.status).toBe("ignorado");
  });

  it("um lote gera um log por evento", async () => {
    const { sb, ops, rpcCalls } = setup();
    const res = await processWebhookEvent(sb, TENANT, "deposito-aprovado", {
      events: [
        credited("e-1"),
        { ...credited("e-2"), data: { ...credited().data, payment_id: "pay-2" } },
        { id: "t", type: "axio.test", data: {} },
      ],
    });
    expect(await res.json()).toMatchObject({ ok: true, batch: 3 });
    expect(ops.filter((o) => o.table === "webhook_logs" && o.op === "insert")).toHaveLength(3);
    expect(
      rpcCalls
        .filter((c) => c.name === "record_financial_webhook_event")
        .map((c) => c.args.p_external_id),
    ).toEqual([PAYMENT, "pay-2"]);
  });

  it("ignora eventos de outro tenant Axio (painel de outra casa apontando para esta URL)", async () => {
    const { sb, ops, rpcCalls } = setup();
    const tenant = { crm_model: null, moeda: null, axio_tenant_id: "01a271a6-outra-casa" };
    const res = await processWebhookEvent(
      sb,
      TENANT,
      "deposito-aprovado",
      { events: [credited()] },
      { tenant },
    );
    expect(await res.json()).toMatchObject({ ok: true, ignored: true, reason: "outra_casa" });
    expect(ops.some((o) => o.table === "players")).toBe(false);
    expect(rpcCalls.some((c) => c.name === "record_financial_webhook_event")).toBe(false);

    const own = { ...tenant, axio_tenant_id: AXIO_TENANT };
    const ok = await processWebhookEvent(
      sb,
      TENANT,
      "deposito-aprovado",
      { events: [credited()] },
      { tenant: own },
    );
    expect(await ok.json()).toMatchObject({ ok: true, evento: "deposito-aprovado" });
  });
});

describe("evento Axio avulso, sem lote (schema_version 2: LaEleBet, ForrandoBet)", () => {
  const pending = {
    id: "01a2a888-aaaa-7d09-93ca-000000000001",
    type: "deposit.pending",
    test: false,
    tenant_id: AXIO_TENANT,
    occurred_at: "2026-12-24T14:51:06.318398Z",
    schema_version: 2,
    context: null,
    data: {
      amount: "560.00",
      method: "pix",
      status: "pending",
      currency: "BRL",
      player_id: PLAYER,
      public_id: "01a2a888-bbbb-7c57-a847-000000000002",
      payment_id: PAYMENT,
      first_deposit: null,
    },
    player: {
      player_id: PLAYER,
      profile: {
        cpf: "52998224725",
        name: "MARIA TESTE",
        email: "maria.teste@example.com",
        phone: "+5511999990001",
        date_of_birth: "1990-01-01",
      },
    },
  };

  it("reconhece o evento avulso e leva o contato de player.profile para data", () => {
    expect(axioEvents(pending)).toEqual([pending]);
    const normalized = normalizeAxioEvent(pending);
    expect(normalized).toMatchObject({
      kind: "event",
      evento: "deposito-pendente",
      payload: {
        event_id: pending.id,
        axio_tenant_id: AXIO_TENANT,
        data: {
          transactionId: PAYMENT,
          player_id: PLAYER,
          name: "MARIA TESTE",
          phone: "+5511999990001",
          cpf: "52998224725",
          birth_date: "1990-01-01",
        },
      },
    });
    expect(normalizeAxioEvent({ ...pending, type: "player.authenticated" })).toMatchObject({
      evento: "login",
    });
  });

  it("registra o depósito pendente pelo payment_id e tenta unir o recadastro em UUIDv7", async () => {
    const { sb, rpcCalls } = setup();
    const res = await processWebhookEvent(sb, TENANT, "deposito-pendente", pending);
    expect(await res.json()).toMatchObject({ ok: true, evento: "deposito-pendente" });
    expect(rpcCalls.find((c) => c.name === "record_financial_webhook_event")?.args).toMatchObject({
      p_kind: "deposit",
      p_status: "pendente",
      p_external_id: PAYMENT,
      p_amount: 560,
    });
  });

  it("recadastro na Axio: conta antiga é a de ID fora do UUIDv7", () => {
    const normalized = normalizeAxioEvent(pending);
    if (normalized.kind !== "event") throw new Error("esperava evento");
    const pattern = recadastroNewIdPattern(normalized.payload);
    expect(pattern).not.toBeNull();
    expect(new RegExp(pattern!, "i").test(PLAYER)).toBe(true);
    expect(new RegExp(pattern!, "i").test("944")).toBe(false);
    expect(new RegExp(pattern!, "i").test("6ac75f3754baf20333b2c6e8")).toBe(false);
  });

  it("payload do envelope user ou do lote não vira evento avulso", () => {
    expect(axioEvents({ type: "x", schema_version: 2, tenant_id: "t", user: { id: 1 } })).toBeNull();
    expect(axioEvents({ type: "deposit", data: { id: 1 } })).toBeNull();
  });
});
