// Rota de SMS da plataforma: travas da troca e leitura do card.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "./sms-bulk.test-support";

const fake = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof createFakeDb> }));
const audit = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
const breaker = vi.hoisted(() => ({ reset: vi.fn(async () => undefined) }));
const cache = vi.hoisted(() => ({ invalidate: vi.fn() }));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createFakeDb } = await import("./sms-bulk.test-support");
  fake.db = createFakeDb();
  return { supabaseAdmin: fake.db.client };
});
vi.mock("@/lib/admin-audit.server", () => ({
  auditAdminAction: vi.fn(async (args: Record<string, unknown>) => {
    audit.calls.push(args);
  }),
}));
vi.mock("@/lib/sms-provider-breaker.server", () => ({
  resetPlatformSmsBreaker: breaker.reset,
}));
vi.mock("@/lib/provider-accounts.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider-accounts.server")>();
  return {
    ...actual,
    invalidateProviderAccountsCache: () => {
      cache.invalidate();
      actual.invalidateProviderAccountsCache();
    },
  };
});

import {
  adminSmsRouteOverviewFor,
  adminSwitchSmsRouteFor,
  SMS_ROUTE_MESSAGES,
} from "./sms-route-admin.server";
import {
  __resetProviderAccountsCacheForTests,
  DEFAULT_INFOBIP_ACCOUNT_ID,
  DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
} from "./provider-accounts.server";

const ADMIN = { userId: "00000000-0000-4000-8000-0000000000ad" };
const NOT_ADMIN = { userId: "00000000-0000-4000-8000-0000000000ee" };
const CASA_UM = "00000000-0000-4000-8000-000000000001";
const CASA_DOIS = "00000000-0000-4000-8000-000000000002";
const CASA_TRES = "00000000-0000-4000-8000-000000000003";
const OWNED = "55555555-5555-4555-8555-555555555555";
const DISABLED = "66666666-6666-4666-8666-666666666666";

function account(row: Record<string, unknown>) {
  fake.db.rows("provider_accounts").push({
    credentials_source: "env",
    credentials_encrypted: null,
    config: {},
    status: "active",
    owner_tenant_id: null,
    created_at: "2026-10-28T00:00:00Z",
    ...row,
  });
}

beforeEach(() => {
  fake.db.reset();
  audit.calls = [];
  breaker.reset.mockClear();
  cache.invalidate.mockClear();
  __resetProviderAccountsCacheForTests();
  fake.db.onRpc("is_super_admin", (args) => ({
    data: args._user_id === ADMIN.userId,
    error: null,
  }));
  account({
    id: DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
    provider: "short_brasil",
    label: "Short Brasil (padrão)",
    channels: ["sms"],
  });
  account({
    id: DEFAULT_INFOBIP_ACCOUNT_ID,
    provider: "infobip",
    label: "Infobip (padrão)",
    channels: ["email", "voice", "sms"],
  });
  fake.db.rows("platform_channel_defaults").push({
    channel: "sms",
    provider_account_id: DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
    updated_at: "2026-12-01T10:00:00Z",
    updated_by: null,
  });
  vi.stubEnv("SHORTCODE_SMS_TOKEN", "token-short");
  vi.stubEnv("INFOBIP_API_KEY", "platform-infobip-key");
  vi.stubEnv("INFOBIP_BASE_URL", "https://platform.api.infobip.com");
});

afterEach(() => vi.unstubAllEnvs());

const toInfobip = (ctx = ADMIN, accountId = DEFAULT_INFOBIP_ACCOUNT_ID) =>
  adminSwitchSmsRouteFor(ctx, { accountId });

function smsDefault() {
  return fake.db.rows("platform_channel_defaults").find((r) => r.channel === "sms")
    ?.provider_account_id;
}

describe("adminSwitchSmsRouteFor", () => {
  it("recusa quem não é super admin e não muda nada", async () => {
    await expect(toInfobip(NOT_ADMIN)).rejects.toThrow(/plataforma/);
    await expect(adminSmsRouteOverviewFor(NOT_ADMIN)).rejects.toThrow(/plataforma/);
    expect(smsDefault()).toBe(DEFAULT_SHORT_BRASIL_ACCOUNT_ID);
    expect(audit.calls).toHaveLength(0);
  });

  it("recusa conta própria de casa", async () => {
    account({
      id: OWNED,
      provider: "infobip",
      label: "Infobip da Casa Um",
      channels: ["sms"],
      owner_tenant_id: CASA_UM,
    });
    await expect(toInfobip(ADMIN, OWNED)).rejects.toThrow(SMS_ROUTE_MESSAGES.owned);
    expect(smsDefault()).toBe(DEFAULT_SHORT_BRASIL_ACCOUNT_ID);
  });

  it("recusa conta desativada", async () => {
    account({
      id: DISABLED,
      provider: "short_brasil",
      label: "Velha",
      channels: ["sms"],
      status: "disabled",
    });
    await expect(toInfobip(ADMIN, DISABLED)).rejects.toThrow(SMS_ROUTE_MESSAGES.inactive);
  });

  it("recusa conta sem o canal SMS", async () => {
    fake.db.rows("provider_accounts").find((r) => r.id === DEFAULT_INFOBIP_ACCOUNT_ID)!.channels = [
      "email",
      "voice",
    ];
    await expect(toInfobip()).rejects.toThrow(SMS_ROUTE_MESSAGES.noSms);
    expect(smsDefault()).toBe(DEFAULT_SHORT_BRASIL_ACCOUNT_ID);
  });

  it("recusa conta sem credenciais", async () => {
    vi.stubEnv("INFOBIP_API_KEY", "");
    await expect(toInfobip()).rejects.toThrow(SMS_ROUTE_MESSAGES.notConfigured);
    expect(cache.invalidate).not.toHaveBeenCalled();
  });

  it("troca: grava a padrão, invalida o cache, fecha o disjuntor e audita", async () => {
    const result = await toInfobip();
    expect(result).toMatchObject({
      changed: true,
      accountId: DEFAULT_INFOBIP_ACCOUNT_ID,
      providerLabel: "Infobip",
      previousAccountId: DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
    });
    const row = fake.db.rows("platform_channel_defaults").find((r) => r.channel === "sms")!;
    expect(row.provider_account_id).toBe(DEFAULT_INFOBIP_ACCOUNT_ID);
    expect(row.updated_by).toBe(ADMIN.userId);
    expect(cache.invalidate).toHaveBeenCalled();
    expect(breaker.reset).toHaveBeenCalledTimes(1);
    expect(audit.calls).toEqual([
      expect.objectContaining({
        actorUserId: ADMIN.userId,
        action: "sms_route.switch",
        before: { channel: "sms", provider_account_id: DEFAULT_SHORT_BRASIL_ACCOUNT_ID },
        after: expect.objectContaining({ provider_account_id: DEFAULT_INFOBIP_ACCOUNT_ID }),
      }),
    ]);
    // Pausa de SMS intocada.
    expect(fake.db.rows("dispatch_pause_state")).toHaveLength(0);
    expect(fake.db.rows("automation_settings")).toHaveLength(0);
  });

  it("escolher a rota que já está ativa não grava nem audita", async () => {
    const result = await toInfobip(ADMIN, DEFAULT_SHORT_BRASIL_ACCOUNT_ID);
    expect(result.changed).toBe(false);
    expect(audit.calls).toHaveLength(0);
    expect(breaker.reset).not.toHaveBeenCalled();
  });
});

describe("adminSmsRouteOverviewFor", () => {
  it("rota atual, contas candidatas, casas que seguem e que não mudam, fila e pausa", async () => {
    account({
      id: OWNED,
      provider: "short_brasil",
      label: "Short da Casa Três",
      channels: ["sms"],
      owner_tenant_id: CASA_TRES,
    });
    fake.db
      .rows("tenants")
      .push(
        { id: CASA_UM, nome: "Casa Um", is_demo: false },
        { id: CASA_DOIS, nome: "Casa Dois", is_demo: false },
        { id: CASA_TRES, nome: "Casa Três", is_demo: false },
        { id: "00000000-0000-4000-8000-0000000000de", nome: "Demo", is_demo: true },
      );
    fake.db
      .rows("tenant_channel_providers")
      .push(
        {
          tenant_id: CASA_DOIS,
          channel: "sms",
          provider_account_id: DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
        },
        { tenant_id: CASA_TRES, channel: "sms", provider_account_id: OWNED },
      );
    fake.db.rows("billing_price_book").push({
      item: "sms",
      provider_unit_cost: 0.059,
      valid_from: "2026-01-01T00:00:00Z",
    });
    fake.db
      .rows("sms_campaigns")
      .push(
        {
          tenant_id: CASA_UM,
          status: "enviando",
          provider_account_id: null,
          total_count: 100,
          sent_count: 30,
          failed_count: 5,
        },
        {
          tenant_id: CASA_DOIS,
          status: "agendada",
          provider_account_id: null,
          total_count: 50,
          sent_count: 0,
          failed_count: 0,
        },
      );
    fake.db
      .rows("journey_enrollments")
      .push(
        { id: "e1", tenant_id: CASA_UM, status: "active", next_run_at: "2026-01-01T00:00:00Z" },
        { id: "e2", tenant_id: CASA_UM, status: "active", next_run_at: "2999-01-01T00:00:00Z" },
      );
    fake.db.rows("dispatch_pause_state").push({ tenant_id: CASA_UM, channel: "sms", paused: true });
    fake.db.rows("platform_channel_default_history").push({
      channel: "sms",
      old_provider_account_id: null,
      new_provider_account_id: DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
      changed_by: null,
      changed_at: "2026-12-10T12:00:00Z",
    });

    const view = await adminSmsRouteOverviewFor(ADMIN);
    expect(view.current).toMatchObject({
      accountId: DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
      providerLabel: "Short Brasil",
      since: "2026-12-10T12:00:00Z",
    });
    expect(view.accounts.map((a) => [a.id, a.current, a.configured, a.costPerSms])).toEqual([
      [DEFAULT_SHORT_BRASIL_ACCOUNT_ID, true, true, 0.059],
      [DEFAULT_INFOBIP_ACCOUNT_ID, false, true, 0.059],
    ]);
    expect(view.accounts[1].blockedReason).toBeNull();
    expect(view.followers.map((h) => h.nome)).toEqual(["Casa Um"]);
    expect(view.otherAccount).toEqual([
      { id: CASA_DOIS, nome: "Casa Dois", accountLabel: "Short Brasil (padrão)" },
    ]);
    expect(view.ownAccount.map((h) => h.nome)).toEqual(["Casa Três"]);
    expect(view.queue).toEqual({ campaignSms: 65, journeyDue: 1 });
    expect(view.pause).toEqual({ pausedHouses: 1, allPaused: true });
  });

  it("saldo e último teste de cada conta vêm das leituras guardadas", async () => {
    fake.db.rows("sms_balance_checks").push({
      checked_at: "2026-12-14T12:00:00Z",
      result: "ok",
      shortcode_sms: 1000,
      error: null,
      provider: "infobip",
      provider_account_id: DEFAULT_INFOBIP_ACCOUNT_ID,
      balance_amount: 59,
      currency: "BRL",
      unit_cost: 0.059,
    });
    fake.db.rows("sms_route_probes").push({
      provider_account_id: DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
      sent_at: "2026-12-14T11:30:00Z",
      result: "accepted",
      delivery_status: "delivered",
    });
    const view = await adminSmsRouteOverviewFor(ADMIN);
    const infobip = view.accounts.find((a) => a.id === DEFAULT_INFOBIP_ACCOUNT_ID)!;
    const short = view.accounts.find((a) => a.id === DEFAULT_SHORT_BRASIL_ACCOUNT_ID)!;
    expect(infobip.balance).toEqual({
      text: expect.stringMatching(/59,00 \(cerca de 1\.000 SMS\)/),
      at: "2026-12-14T12:00:00Z",
    });
    expect(infobip.probe).toBeNull();
    expect(short.probe).toEqual({ text: "entregue", at: "2026-12-14T11:30:00Z" });
  });

  it("conta sem credenciais aparece bloqueada com o motivo", async () => {
    vi.stubEnv("INFOBIP_API_KEY", "");
    const view = await adminSmsRouteOverviewFor(ADMIN);
    const infobip = view.accounts.find((a) => a.id === DEFAULT_INFOBIP_ACCOUNT_ID)!;
    expect(infobip.configured).toBe(false);
    expect(infobip.blockedReason).toBe(SMS_ROUTE_MESSAGES.notConfigured);
  });
});
