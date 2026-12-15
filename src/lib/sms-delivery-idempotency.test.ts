// ENV-02 — "provider accepted -> commit failed -> retry" must not send or charge
// twice. Exercises the real sendSmsInternal against an in-memory stand-in for
// sms_send_logs and the SMS credit ledger (reserve/refund keep the production
// idempotency-key semantics of apply_sms_credit_mutation).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  smsLogs: [] as Row[],
  ledger: [] as Row[],
  failNextLogInsert: false,
  providerAccounts: [] as Row[],
  overrides: [] as Row[],
  defaults: [] as Row[],
  /** provider_breaker_report_failure calls (which breaker key opened). */
  breakerFailures: [] as Row[],
}));

vi.mock("@/integrations/supabase/client.server", () => {
  type Filter = (row: Row) => boolean;
  const tables: Record<string, () => Row[]> = {
    sms_send_logs: () => state.smsLogs,
    wallet_ledger: () => state.ledger,
    link_dispatches: () => [],
    // No house-owned accounts: the provider-account snapshot loads empty
    // (without it a house send fails closed, I2).
    provider_accounts: () => state.providerAccounts,
    tenant_channel_providers: () => state.overrides,
    platform_channel_defaults: () => state.defaults,
    tenant_channel_account_options: () => [],
  };
  function from(table: string) {
    const filters: Filter[] = [];
    let insertRow: Row | null = null;
    const result = () => {
      if (insertRow) {
        if (table === "sms_send_logs" && state.failNextLogInsert) {
          state.failNextLogInsert = false;
          return { data: null, error: { message: "connection reset" } };
        }
        const row = { id: `log-${state.smsLogs.length + 1}`, ...insertRow };
        tables[table]().push(row);
        return { data: row, error: null };
      }
      return { data: tables[table]().filter((row) => filters.every((f) => f(row))), error: null };
    };
    const builder: any = {
      select: () => builder,
      update: () => builder,
      insert: (row: Row) => {
        insertRow = row;
        return builder;
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      limit: () => builder,
      single: async () => result(),
      maybeSingle: async () => result(),
      then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve, reject),
    };
    return builder;
  }
  const UNIT_PRICE = 0.08;
  function reserve(args: Row) {
    const existing = state.ledger.find(
      (row) => row.tenant_id === args._tenant && row.idempotency_key === args._idempotency_key,
    );
    if (existing) return { data: { ok: true, idempotent: true, amount: existing.amount }, error: null };
    const units = Number(args._units ?? 1);
    const amount = -(units * UNIT_PRICE);
    state.ledger.push({
      tenant_id: args._tenant,
      idempotency_key: args._idempotency_key,
      reference_id: args._reference_id,
      units,
      amount,
      entry_type: "usage_reservation",
    });
    return { data: { ok: true, idempotent: false, amount, exempt: false }, error: null };
  }
  function refund(args: Row) {
    const existing = state.ledger.find(
      (row) => row.tenant_id === args._tenant && row.idempotency_key === args._idempotency_key,
    );
    if (existing) return { data: { ok: true, idempotent: true }, error: null };
    const reservation = state.ledger.find(
      (row) =>
        row.tenant_id === args._tenant &&
        row.reference_id === args._reference_id &&
        row.entry_type === "usage_reservation",
    );
    if (!reservation) return { data: { ok: false, reason: "reservation_not_found" }, error: null };
    const alreadyRefunded = state.ledger.some(
      (row) => row.entry_type === "usage_refund" && row.reference_id === args._reference_id,
    );
    if (alreadyRefunded) return { data: { ok: false, reason: "already_refunded" }, error: null };
    state.ledger.push({
      tenant_id: args._tenant,
      idempotency_key: args._idempotency_key,
      reference_id: args._reference_id,
      units: reservation.units,
      amount: -Number(reservation.amount),
      entry_type: "usage_refund",
    });
    return { data: { ok: true, idempotent: false }, error: null };
  }
  async function rpc(fn: string, args: Row) {
    if (fn === "wallet_reserve") return reserve(args);
    if (fn === "wallet_refund") return refund(args);
    if (fn === "provider_breaker_report_failure") {
      state.breakerFailures.push(args);
      return { data: [{ state: "open", opened: false }], error: null };
    }
    throw new Error(`unexpected rpc ${fn}`);
  }
  return { supabaseAdmin: { from, rpc } };
});

vi.mock("@/lib/tenant-access.server", () => ({
  assertTenantCanOperate: vi.fn(async () => undefined),
  // The demo send guard has its own coverage (demo-send-guard.channels.test.ts).
  assertTenantCanSendExternally: vi.fn(async () => undefined),
  assertTenantNotDemoForSend: vi.fn(async () => undefined),
  demoSendBlockedReason: vi.fn(async () => null),
  resolveCurrentTenantId: vi.fn(),
  resolveOperationalTenantId: vi.fn(),
}));
vi.mock("./consent.server", () => ({ isChannelRevoked: vi.fn(async () => false) }));
vi.mock("./dispatch-pause-insufficient.server", () => ({
  pauseChannelForInsufficientFunds: vi.fn(async () => undefined),
}));
vi.mock("./tenant-channels.server", () => ({ isChannelEnabled: vi.fn(async () => true) }));
vi.mock("./shortio.server", () => ({
  prepareTrackedText: vi.fn(async (content: string) => ({ content, links: [] })),
  markTrackedDispatchesSent: vi.fn(async () => undefined),
  markTrackedDispatchesFailed: vi.fn(async () => undefined),
}));

import { isChannelEnabled } from "./tenant-channels.server";
import { pauseChannelForInsufficientFunds } from "./dispatch-pause-insufficient.server";
import {
  __resetProviderAccountsCacheForTests,
  DEFAULT_INFOBIP_ACCOUNT_ID,
} from "./provider-accounts.server";
import {
  reserveSmsCreditForDelivery,
  sendSmsInternal,
  smsBillingReference,
} from "./sms.functions";

const TENANT = "00000000-0000-4000-8000-000000000001";
const KEY = "11111111-1111-4111-8111-111111111111";

function providerAccepts() {
  return vi.fn(async () =>
    new Response(JSON.stringify([{ external_id: KEY, status: "accepted" }]), { status: 200 }),
  );
}

function providerRejects() {
  return vi.fn(async () =>
    new Response(JSON.stringify([{ external_id: KEY, status: "rejected" }]), { status: 400 }),
  );
}

const send = () =>
  sendSmsInternal({
    to: "+5511999999999",
    content: "Oi",
    tenantId: TENANT,
    playerId: "00000000-0000-4000-8000-000000000101",
    deliveryKey: KEY,
  });

const charged = () =>
  state.ledger
    .filter((row) => row.entry_type === "usage_reservation" || row.entry_type === "usage_refund")
    .reduce((sum, row) => sum + Number(row.units) * (row.entry_type === "usage_refund" ? -1 : 1), 0);

describe("SMS delivery idempotency (ENV-02)", () => {
  beforeEach(() => {
    state.smsLogs.length = 0;
    state.ledger.length = 0;
    state.failNextLogInsert = false;
    state.providerAccounts.length = 0;
    state.overrides.length = 0;
    state.defaults.length = 0;
    state.breakerFailures.length = 0;
    __resetProviderAccountsCacheForTests();
    vi.mocked(pauseChannelForInsufficientFunds).mockClear();
    process.env.SHORTCODE_SMS_TOKEN = "test-token";
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    delete process.env.SHORTCODE_SMS_TOKEN;
  });

  it("derives a deterministic billing reference per delivery and generation", () => {
    expect(smsBillingReference(KEY, 0)).toBe(`delivery:${KEY}`);
    expect(smsBillingReference(KEY, 2)).toBe(`delivery:${KEY}:2`);
  });

  it("accepted -> commit failed -> retry: one provider call and one charge", async () => {
    const fetchMock = providerAccepts();
    vi.stubGlobal("fetch", fetchMock);

    const first = await send();
    expect(first.ok).toBe(true);
    // The journey worker crashes here (finishExecution/release failed) and retries.
    const retry = await send();

    expect(retry).toMatchObject({ ok: true, alreadySent: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(charged()).toBe(1);
    expect(state.smsLogs).toHaveLength(1);
  });

  it("records the sending campaign on the log only when one is given", async () => {
    vi.stubGlobal("fetch", providerAccepts());
    await sendSmsInternal({
      to: "+5511999999999",
      content: "Oi",
      tenantId: TENANT,
      playerId: "00000000-0000-4000-8000-000000000101",
      deliveryKey: KEY,
      campaignId: "00000000-0000-4000-8000-0000000000c1",
    });
    expect(state.smsLogs[0]).toMatchObject({ campaign_id: "00000000-0000-4000-8000-0000000000c1" });

    state.smsLogs.length = 0;
    vi.stubGlobal("fetch", providerAccepts());
    await sendSmsInternal({ to: "+5511999999998", content: "Oi", tenantId: TENANT });
    expect(state.smsLogs[0]).not.toHaveProperty("campaign_id");
  });

  it("accepted but the send log failed: still reported as sent, so nobody retries and resends it", async () => {
    const fetchMock = providerAccepts();
    vi.stubGlobal("fetch", fetchMock);
    state.failNextLogInsert = true;

    const first = await send();

    expect(first.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(charged()).toBe(1);
    expect(state.ledger.map((row) => row.idempotency_key)).toEqual([
      `sms-reserve:delivery:${KEY}`,
    ]);
  });

  it("rejected and the send log failed: still an error (nothing was sent)", async () => {
    vi.stubGlobal("fetch", providerRejects());
    state.failNextLogInsert = true;

    await expect(send()).rejects.toThrow(/Falha ao registrar envio SMS/);
    expect(charged()).toBe(0);
  });

  it("rejected and refunded: the retry is charged again under the next generation", async () => {
    vi.stubGlobal("fetch", providerRejects());
    const first = await send();
    expect(first.ok).toBe(false);
    expect(charged()).toBe(0);

    const fetchMock = providerAccepts();
    vi.stubGlobal("fetch", fetchMock);
    const retry = await send();

    expect(retry.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(charged()).toBe(1);
    expect(state.ledger.map((row) => row.idempotency_key)).toEqual([
      `sms-reserve:delivery:${KEY}`,
      `sms-refund:delivery:${KEY}`,
      `sms-reserve:delivery:${KEY}:1`,
    ]);
  });

  it("without a delivery key every reservation is a new charge (campaigns unchanged)", async () => {
    const a = await reserveSmsCreditForDelivery(TENANT, null, 1);
    const b = await reserveSmsCreditForDelivery(TENANT, undefined, 1);
    expect(a.ok && b.ok).toBe(true);
    expect(a.referenceId).not.toBe(b.referenceId);
    expect(charged()).toBe(2);
  });

  it("reuses a non-refunded reservation for the same delivery key", async () => {
    const a = await reserveSmsCreditForDelivery(TENANT, KEY, 1);
    const b = await reserveSmsCreditForDelivery(TENANT, KEY, 1);
    expect(a).toEqual({ ok: true, referenceId: `delivery:${KEY}` });
    expect(b).toEqual(a);
    expect(charged()).toBe(1);
  });

  it("B1: a timeout/reset after sending is NOT retried and comes back as outcome_unknown", async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await send();
    expect(fetchMock).toHaveBeenCalledOnce(); // never resent inside callShortBrasil
    expect(result).toMatchObject({ ok: false, status: 0, errorKind: "outcome_unknown" });
  });

  it("a Short Brasil timeout stays charged, is logged as sent and is never resent", async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await send();

    expect(charged()).toBe(1);
    expect(state.ledger.map((row) => row.idempotency_key)).toEqual([
      `sms-reserve:delivery:${KEY}`,
    ]);
    expect(state.smsLogs).toHaveLength(1);
    expect(state.smsLogs[0]).toMatchObject({ status: "sent", error: null });
    expect(state.smsLogs[0].provider_response).toMatchObject({
      outcome_unknown: true,
      credit_reserved: true,
    });

    const retry = await send();
    expect(retry).toMatchObject({ ok: true, alreadySent: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(charged()).toBe(1);
  });

  it("B1: a request that never left (ECONNREFUSED) is retried and reported as not_sent", async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await send();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ ok: false, status: 0, errorKind: "not_sent" });
  }, 10_000);

  describe("Short Brasil refusals with HTTP 200 (incident 27-28/10/2026)", () => {
    const refusal = (body: Row) => vi.fn(async () => Response.json(body, { status: 200 }));
    beforeEach(() => {
      delete process.env.SHORTCODE_SMS_TOKEN;
      vi.stubEnv("SHORT_BRASIL_SMS_USUARIO", "user");
      vi.stubEnv("SHORT_BRASIL_SMS_CHAVE", "key");
    });

    it("status 5 'Saldo insuficiente' is an account refusal: not sent, refunded", async () => {
      vi.stubGlobal("fetch", refusal({ status: 5, statusDetalhe: "Saldo insuficiente" }));
      const result = await send();
      expect(result).toMatchObject({ ok: false, status: 200 });
      expect(charged()).toBe(0);
      expect(state.smsLogs[0]).toMatchObject({ status: "error", error: "Short Brasil: saldo insuficiente" });
    });

    it("an unknown status without a message id is a refusal, never a silent success", async () => {
      vi.stubGlobal("fetch", refusal({ status: 7, statusDetalhe: "Algo novo" }));
      const result = await send();
      expect(result.ok).toBe(false);
      expect(charged()).toBe(0);
      expect(state.smsLogs[0]).toMatchObject({ status: "error" });
    });

    it("an accepted message (id, no status) is still sent and charged", async () => {
      vi.stubGlobal("fetch", refusal({ id: "msg-1", parceiroId: KEY }));
      const result = await send();
      expect(result.ok).toBe(true);
      expect(charged()).toBe(1);
      expect(state.smsLogs[0]).toMatchObject({ status: "sent", provider_message_id: "msg-1" });
    });
  });

  it("B1: missing credentials are reported as misconfigured without calling the provider", async () => {
    delete process.env.SHORTCODE_SMS_TOKEN;
    vi.stubEnv("SHORT_BRASIL_SMS_USUARIO", "");
    vi.stubEnv("SHORT_BRASIL_SMS_CHAVE", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await send();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, errorKind: "misconfigured" });
  });

  it("channel SMS disabled for the house: channel_disabled, no reservation, no provider call", async () => {
    vi.mocked(isChannelEnabled).mockResolvedValueOnce(false);
    const fetchMock = providerAccepts();
    vi.stubGlobal("fetch", fetchMock);
    const result = await send();
    expect(result).toMatchObject({
      ok: false,
      errorKind: "channel_disabled",
      error: "O canal SMS está desabilitado para esta casa.",
    });
    expect(isChannelEnabled).toHaveBeenCalledWith(TENANT, "sms");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.ledger).toHaveLength(0);
  });

  describe("Infobip as the SMS route", () => {
    const infobipRow = {
      id: DEFAULT_INFOBIP_ACCOUNT_ID,
      provider: "infobip",
      label: "Infobip (padrão)",
      channels: ["sms", "email", "voice"],
      credentials_source: "env",
      credentials_encrypted: null,
      config: {},
      status: "active",
      owner_tenant_id: null,
      disabled_reason: null,
    };
    /** Platform default = Infobip (super admin switched the route). */
    const infobipIsDefault = () => {
      state.providerAccounts.push(infobipRow);
      state.defaults.push({ channel: "sms", provider_account_id: DEFAULT_INFOBIP_ACCOUNT_ID });
    };
    const noCredits = () =>
      vi.fn(async () =>
        Response.json({
          messages: [
            {
              messageId: KEY,
              status: { groupId: 5, groupName: "REJECTED", name: "REJECTED_NOT_ENOUGH_CREDITS" },
            },
          ],
        }),
      );
    beforeEach(() => {
      vi.stubEnv("INFOBIP_BASE_URL", "https://api.infobip.test");
      vi.stubEnv("INFOBIP_API_KEY", "ib-key");
    });

    it("a timeout stays charged, keeps our key as the Infobip id and is never resent", async () => {
      infobipIsDefault();
      const fetchMock = vi.fn(async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      const first = await send();
      expect(first).toMatchObject({ ok: false, status: 0, errorKind: "outcome_unknown", provider: "infobip" });

      expect(String((fetchMock.mock.calls[0] as unknown[] | undefined)?.[0])).toBe(
        "https://api.infobip.test/sms/2/text/advanced",
      );
      expect(charged()).toBe(1);
      expect(state.smsLogs).toHaveLength(1);
      expect(state.smsLogs[0]).toMatchObject({
        provider: "infobip",
        status: "sent",
        error: null,
        idempotency_key: KEY,
        // The late delivery report finds the row by it.
        provider_message_id: KEY,
      });
      expect(state.smsLogs[0].provider_response).toMatchObject({
        outcome_unknown: true,
        credit_reserved: true,
      });

      const retry = await send();
      expect(retry).toMatchObject({ ok: true, alreadySent: true, provider: "infobip" });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(charged()).toBe(1);
    });

    it("an accepted send reports its provider (journey/run labels)", async () => {
      infobipIsDefault();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({ messages: [{ messageId: KEY, status: { groupId: 1, groupName: "PENDING" } }] }),
        ),
      );
      expect(await send()).toMatchObject({ ok: true, provider: "infobip" });
      expect(state.smsLogs[0]).toMatchObject({ provider: "infobip", provider_message_id: KEY });
    });

    it("no credits on the PLATFORM default only opens the 'sms' breaker, never pauses the channel", async () => {
      // Same as Short Brasil 505: the breaker recovers by itself (half-open
      // probe after the recharge); the channel pause would need a manual unpause.
      infobipIsDefault();
      vi.stubGlobal("fetch", noCredits());
      const r = await send();
      expect(r).toMatchObject({ ok: false, errorKind: "provider_account" });
      expect(pauseChannelForInsufficientFunds).not.toHaveBeenCalled();
      expect(state.breakerFailures).toEqual([
        expect.objectContaining({ p_channel: "sms", p_reason: "no_balance" }),
      ]);
      expect(charged()).toBe(0);
    });

    it("no credits on an Infobip account that is NOT the default never pauses the channel", async () => {
      // Default stays Short Brasil; only this house is routed to Infobip.
      state.providerAccounts.push(infobipRow);
      state.overrides.push({
        tenant_id: TENANT,
        channel: "sms",
        provider_account_id: DEFAULT_INFOBIP_ACCOUNT_ID,
      });
      vi.stubGlobal("fetch", noCredits());
      const r = await send();
      expect(r).toMatchObject({ ok: false, errorKind: "provider_account" });
      expect(pauseChannelForInsufficientFunds).not.toHaveBeenCalled();
      expect(state.breakerFailures).toEqual([
        expect.objectContaining({
          p_channel: `sms:${DEFAULT_INFOBIP_ACCOUNT_ID}`,
          p_reason: "no_balance",
        }),
      ]);
    });
  });
});
