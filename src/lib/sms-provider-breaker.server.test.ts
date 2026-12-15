// Breaker key of the platform SMS route: 'sms' follows the CURRENT platform
// default (Short Brasil or Infobip, chosen by the super admin); every other
// account, the old default included, has its own 'sms:<id>' row.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "./sms-bulk.test-support";

const fake = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof createFakeDb>,
  defaultId: "00000000-0000-4000-a000-00000000a001",
  rpcRow: null as Record<string, unknown> | null,
}));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createFakeDb } = await import("./sms-bulk.test-support");
  fake.db = createFakeDb();
  const client = fake.db.client as unknown as Record<string, unknown>;
  return {
    supabaseAdmin: {
      ...client,
      from: (client.from as (t: string) => unknown).bind(client),
      rpc: vi.fn(async () => ({ data: fake.rpcRow, error: null })),
    },
  };
});
vi.mock("@/lib/provider-accounts.server", () => ({
  platformSmsDefaultIdSync: () => fake.defaultId,
}));
vi.mock("@/lib/observability/sentry.server", () => ({ captureServerMessage: vi.fn() }));
vi.mock("@/lib/observability/job-monitor.server", () => ({ pingHeartbeat: vi.fn(async () => undefined) }));

import { captureServerMessage } from "@/lib/observability/sentry.server";
import {
  __resetSmsBreakerCacheForTests,
  cachedSmsBreaker,
  isPlatformSmsDefaultAccount,
  PLATFORM_SMS_BREAKER_KEY,
  reportSmsProviderAccountFailure,
  resetPlatformSmsBreaker,
  smsAccountAlertLabel,
  smsBreakerKey,
} from "./sms-provider-breaker.server";

const SHORT_BRASIL = "00000000-0000-4000-a000-00000000a001";
const INFOBIP = "00000000-0000-4000-a000-00000000a002";
const HOUSE_OWN = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  fake.db.reset();
  fake.defaultId = SHORT_BRASIL;
  fake.rpcRow = null;
  __resetSmsBreakerCacheForTests();
  vi.mocked(captureServerMessage).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("smsBreakerKey", () => {
  it("default Short Brasil: Short Brasil (and no account) is 'sms', Infobip has its own row", () => {
    expect(smsBreakerKey(SHORT_BRASIL)).toBe(PLATFORM_SMS_BREAKER_KEY);
    expect(smsBreakerKey(null)).toBe("sms");
    expect(smsBreakerKey(undefined)).toBe("sms");
    expect(smsBreakerKey(INFOBIP)).toBe(`sms:${INFOBIP}`);
    expect(smsBreakerKey(HOUSE_OWN)).toBe(`sms:${HOUSE_OWN}`);
  });

  it("default Infobip: Infobip is 'sms'; Short Brasil (a house overridden to it) gets its own row", () => {
    fake.defaultId = INFOBIP;
    expect(smsBreakerKey(INFOBIP)).toBe("sms");
    expect(smsBreakerKey(null)).toBe("sms");
    expect(smsBreakerKey(SHORT_BRASIL)).toBe(`sms:${SHORT_BRASIL}`);
    expect(smsBreakerKey(HOUSE_OWN)).toBe(`sms:${HOUSE_OWN}`);
  });

  it("isPlatformSmsDefaultAccount: only the ownerless current default", () => {
    fake.defaultId = INFOBIP;
    expect(isPlatformSmsDefaultAccount({ id: INFOBIP, ownerTenantId: null })).toBe(true);
    expect(isPlatformSmsDefaultAccount({ id: SHORT_BRASIL, ownerTenantId: null })).toBe(false);
    expect(isPlatformSmsDefaultAccount({ id: HOUSE_OWN, ownerTenantId: "t1" })).toBe(false);
  });
});

describe("alerts name the account", () => {
  it("a non-default platform account is named by provider and label, not only its id", async () => {
    fake.defaultId = INFOBIP;
    fake.rpcRow = { state: "open", opened: true, open_count: 1, alert_due: true };
    await reportSmsProviderAccountFailure({
      reason: "no_balance",
      error: "505",
      sendStartedAt: new Date(),
      key: smsBreakerKey(SHORT_BRASIL),
      accountLabel: smsAccountAlertLabel({ provider: "short_brasil", label: "Short Brasil (padrão)" }),
    });
    expect(vi.mocked(captureServerMessage).mock.calls[0][0]).toBe(
      "Envio de SMS suspenso (conta Short Brasil · Short Brasil (padrão)): provedor recusou a conta (sem saldo)",
    );
  });

  it("the platform default keeps the original text", async () => {
    fake.rpcRow = { state: "open", opened: true, open_count: 1, alert_due: true };
    await reportSmsProviderAccountFailure({
      reason: "auth",
      error: "401",
      sendStartedAt: new Date(),
      key: "sms",
      accountLabel: "Short Brasil · padrão",
    });
    expect(vi.mocked(captureServerMessage).mock.calls[0][0]).toBe(
      "Envio de SMS suspenso: provedor recusou a conta (autenticação/sem saldo)",
    );
  });
});

describe("resetPlatformSmsBreaker", () => {
  it("closes the 'sms' row (route switch) and leaves other accounts' rows alone", async () => {
    fake.db.rows("provider_circuit_breakers").push(
      { channel: "sms", state: "open", open_count: 3, reason: "no_balance", backoff_until: "x" },
      { channel: `sms:${SHORT_BRASIL}`, state: "open", open_count: 1, reason: "auth" },
    );
    await resetPlatformSmsBreaker();
    const rows = fake.db.rows("provider_circuit_breakers");
    expect(rows[0]).toMatchObject({ state: "closed", open_count: 0, reason: null, backoff_until: null });
    expect(rows[1]).toMatchObject({ state: "open", open_count: 1 });
    expect(cachedSmsBreaker("sms").state).toBe("closed");
  });

  it("without a row it is a no-op", async () => {
    await expect(resetPlatformSmsBreaker()).resolves.toBeUndefined();
  });
});
