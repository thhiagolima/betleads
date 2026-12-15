import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ admin: null as unknown as ReturnType<typeof createFakeDb> }));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createFakeDb } = await import("@/lib/sms-bulk.test-support");
  fake.admin = createFakeDb();
  return { supabaseAdmin: fake.admin.client };
});

const mocks = vi.hoisted(() => ({
  postShortBrasilSingle: vi.fn(),
  postInfobipSms: vi.fn(),
  defaultId: "00000000-0000-4000-a000-00000000a001",
}));

const INFOBIP_ID = "00000000-0000-4000-a000-00000000a002";

vi.mock("@/lib/provider-accounts.server", () => ({
  DEFAULT_SHORT_BRASIL_ACCOUNT_ID: "00000000-0000-4000-a000-00000000a001",
  DEFAULT_INFOBIP_ACCOUNT_ID: "00000000-0000-4000-a000-00000000a002",
  platformDefaultAccountId: vi.fn(async () => mocks.defaultId),
  loadProviderAccountForAdmin: vi.fn(async (id: string) =>
    id === "00000000-0000-4000-a000-00000000a002"
      ? { id, provider: "infobip", label: "Infobip padrão", baseUrl: "https://x.api.infobip.com", apiKey: "k" }
      : { id, provider: "short_brasil", label: "Short Brasil padrão" },
  ),
}));

vi.mock("@/lib/infobip-sms.server", () => ({ postInfobipSms: mocks.postInfobipSms }));

vi.mock("@/lib/sms.functions", () => ({
  postShortBrasilSingle: mocks.postShortBrasilSingle,
  summarizeProviderError: (_status: number, body: { status?: number }) =>
    body?.status === 5 ? "Short Brasil: saldo insuficiente" : "HTTP 500 do provedor",
}));

import { createFakeDb } from "@/lib/sms-bulk.test-support";

import {
  applyInfobipProbeReports,
  applyRouteProbeCallback,
  loadProbeOverview,
  loadProbeStatus,
  unmatchedMessageIdsOf,
  unmatchedReportCount,
  normalizeProbePhones,
  runSmsRouteProbe,
  saveProbeSettings,
} from "./sms-route-probe.server";

const NOW = new Date("2026-11-13T15:00:00.000Z");
const USER = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  fake.admin.reset();
  mocks.postShortBrasilSingle.mockReset();
  mocks.postInfobipSms.mockReset();
  mocks.defaultId = "00000000-0000-4000-a000-00000000a001";
});

describe("settings", () => {
  it("normalizes, dedupes and validates phones", () => {
    expect(normalizeProbePhones(["(11) 99999-8888", "5511999998888", " "])).toEqual([
      "+5511999998888",
    ]);
    expect(() => normalizeProbePhones(["123"])).toThrow(/inválido/);
  });

  it("refuses to enable without a phone", async () => {
    await expect(saveProbeSettings({ enabled: true, phones: [] }, USER)).rejects.toThrow(
      /pelo menos um número/,
    );
  });
});

describe("runSmsRouteProbe", () => {
  it("does nothing while disabled, unless forced", async () => {
    await saveProbeSettings({ enabled: false, phones: ["11999998888"] }, USER);
    expect(await runSmsRouteProbe(NOW)).toMatchObject({ skipped: "disabled", sent: 0 });
    expect(mocks.postShortBrasilSingle).not.toHaveBeenCalled();

    mocks.postShortBrasilSingle.mockResolvedValue({ ok: true, status: 200, body: { id: "P1" } });
    expect(await runSmsRouteProbe(NOW, { force: true })).toMatchObject({ skipped: null, sent: 1 });
  });

  it("sends one SMS per phone with unique codes and records the result", async () => {
    await saveProbeSettings({ enabled: true, phones: ["11999998888", "21988887777"] }, USER);
    mocks.postShortBrasilSingle
      .mockResolvedValueOnce({ ok: true, status: 200, body: { id: "P1", parceiroId: "x" } })
      .mockResolvedValueOnce({ ok: false, status: 200, body: { status: 5 } });

    const result = await runSmsRouteProbe(NOW);
    expect(result.results).toEqual(["accepted", "no_balance"]);

    const probes = fake.admin.rows("sms_route_probes");
    expect(probes).toHaveLength(2);
    expect(probes[0].probe_code).not.toBe(probes[1].probe_code);
    expect(probes[0].round_id).toBe(probes[1].round_id);
    expect(String(probes[0].message)).toContain(String(probes[0].probe_code));
    expect(probes[0].message).not.toBe(probes[1].message);
    expect(probes[0].provider_message_id).toBe("P1");
    expect(probes[1]).toMatchObject({
      result: "no_balance",
      error: "Short Brasil: saldo insuficiente",
      provider_message_id: null,
    });
    // Nada vai para a tabela de envios das casas.
    expect(fake.admin.rows("sms_send_logs")).toHaveLength(0);

    const [, , , key] = mocks.postShortBrasilSingle.mock.calls[0];
    expect(probes[0].idempotency_key).toBe(key);
  });

  it("purges probes older than the retention", async () => {
    await saveProbeSettings({ enabled: true, phones: ["11999998888"] }, USER);
    fake.admin.rows("sms_route_probes").push({ id: "old", sent_at: "2026-09-01T00:00:00.000Z" });
    mocks.postShortBrasilSingle.mockResolvedValue({ ok: true, status: 200, body: { id: "P1" } });
    await runSmsRouteProbe(NOW);
    expect(fake.admin.rows("sms_route_probes").some((r) => r.id === "old")).toBe(false);
  });
});

describe("applyRouteProbeCallback", () => {
  beforeEach(() => {
    fake.admin.rows("sms_route_probes").push({
      id: "p1",
      provider_message_id: "PID",
      idempotency_key: "KEY",
      delivery_status: null,
    });
  });

  it("matches by provider id or idempotency key", async () => {
    const base = { deliveredAt: null, error: null, payload: {} };
    expect(
      await applyRouteProbeCallback({
        ...base,
        providerMessageId: "PID",
        idempotencyKey: null,
        deliveryStatus: "sent",
      }),
    ).toBe(true);
    expect(
      await applyRouteProbeCallback({
        ...base,
        providerMessageId: "other",
        idempotencyKey: "KEY",
        deliveryStatus: "delivered",
        deliveredAt: "2026-11-13T15:01:00.000Z",
      }),
    ).toBe(true);
    expect(fake.admin.rows("sms_route_probes")[0]).toMatchObject({
      delivery_status: "delivered",
      delivered_at: "2026-11-13T15:01:00.000Z",
    });
    expect(
      await applyRouteProbeCallback({
        ...base,
        providerMessageId: "nope",
        idempotencyKey: "nope",
        deliveryStatus: "delivered",
      }),
    ).toBe(false);
  });

  it("never downgrades a final status", async () => {
    const base = { providerMessageId: "PID", idempotencyKey: null, error: null, payload: {} };
    await applyRouteProbeCallback({ ...base, deliveryStatus: "delivered", deliveredAt: null });
    await applyRouteProbeCallback({ ...base, deliveryStatus: "sent", deliveredAt: null });
    expect(fake.admin.rows("sms_route_probes")[0].delivery_status).toBe("delivered");
  });
});

describe("loadProbeOverview", () => {
  it("returns settings, status and the recent probes", async () => {
    await saveProbeSettings({ enabled: true, phones: ["11999998888"] }, USER);
    mocks.postShortBrasilSingle.mockResolvedValue({ ok: false, status: 200, body: { status: 5 } });
    await runSmsRouteProbe(new Date());
    const overview = await loadProbeOverview(new Date());
    expect(overview.settings.phones).toEqual(["+5511999998888"]);
    expect(overview.status.balance).toBe("no_balance");
    expect(overview.recent).toHaveLength(1);
    expect(overview.accountLabel).toBe("Short Brasil padrão");
  });
});

describe("rota Infobip", () => {
  const accepted = (key: string) => ({
    ok: true,
    status: 200,
    body: { messages: [{ messageId: key, status: { groupId: 1, groupName: "PENDING" } }] },
    idempotencyKey: key,
    errorKind: null,
    providerAccountId: INFOBIP_ID,
    providerMessageId: key,
    accountReason: null,
    errorSummary: null,
  });

  it("com a Infobip como rota o teste sai pela Infobip, com o código na chave", async () => {
    mocks.defaultId = INFOBIP_ID;
    await saveProbeSettings({ enabled: true, phones: ["11999998888"] }, USER);
    mocks.postInfobipSms.mockImplementation(async (_a, _to, _msg, key: string) => accepted(key));

    const result = await runSmsRouteProbe(NOW);

    expect(result).toMatchObject({ sent: 1, results: ["accepted"], provider: "infobip" });
    expect(mocks.postShortBrasilSingle).not.toHaveBeenCalled();
    const [account, , , key] = mocks.postInfobipSms.mock.calls[0];
    expect(account.id).toBe(INFOBIP_ID);
    const [probe] = fake.admin.rows("sms_route_probes");
    expect(key).toBe(probe.idempotency_key);
    expect(String(key)).toMatch(new RegExp(`^sms-probe-${probe.probe_code}-`));
    expect(probe).toMatchObject({
      provider: "infobip",
      provider_account_id: INFOBIP_ID,
      provider_message_id: key,
      result: "accepted",
    });
  });

  it("sem crédito na Infobip vira sem saldo; chave recusada vira credencial recusada", async () => {
    mocks.defaultId = INFOBIP_ID;
    await saveProbeSettings({ enabled: true, phones: ["11999998888", "21988887777"] }, USER);
    mocks.postInfobipSms
      .mockResolvedValueOnce({
        ok: false,
        status: 200,
        body: {},
        accountReason: "no_balance",
        errorSummary: "Conta Infobip sem crédito (NOT_ENOUGH_CREDITS)",
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        body: {},
        accountReason: "auth",
        errorSummary: "A Infobip recusou as credenciais da conta (401)",
      });
    const result = await runSmsRouteProbe(NOW);
    expect(result.results).toEqual(["no_balance", "auth_error"]);
    const status = await loadProbeStatus(new Date());
    expect(status.provider).toBe("infobip");
    expect(status.providerLabel).toBe("Infobip");
    expect(status.balance).toBe("no_balance");
  });

  it("depois de trocar a rota, o status só olha as sondas da rota nova", async () => {
    await saveProbeSettings({ enabled: true, phones: ["11999998888"] }, USER);
    mocks.postShortBrasilSingle.mockResolvedValue({ ok: false, status: 200, body: { status: 5 } });
    await runSmsRouteProbe(new Date());
    expect((await loadProbeStatus(new Date())).balance).toBe("no_balance");

    mocks.defaultId = INFOBIP_ID;
    const status = await loadProbeStatus(new Date());
    expect(status.providerLabel).toBe("Infobip");
    expect(status.balance).toBe("unknown");
    const overview = await loadProbeOverview(new Date());
    expect(overview.route).toMatchObject({ provider: "infobip", label: "Infobip" });
    // O histórico mostra as duas rotas.
    expect(overview.recent).toHaveLength(1);
  });

  it("o relatório de entrega da Infobip confirma a sonda pela chave", async () => {
    fake.admin.rows("sms_route_probes").push({
      id: "pi",
      provider_message_id: "sms-probe-ABC234-u1",
      idempotency_key: "sms-probe-ABC234-u1",
      delivery_status: null,
    });
    const body = {
      results: [
        // Envio de uma casa: nunca consultado como sonda.
        { messageId: "casa-123", status: { groupName: "DELIVERED" } },
        {
          messageId: "sms-probe-ABC234-u1",
          callbackData: "sms-probe-ABC234-u1",
          doneAt: "2026-12-14T15:01:00.000+0000",
          status: { groupName: "DELIVERED" },
        },
      ],
    };
    expect(await applyInfobipProbeReports(body)).toBe(1);
    expect(fake.admin.rows("sms_route_probes")[0]).toMatchObject({
      delivery_status: "delivered",
      delivered_at: "2026-12-14T15:01:00.000Z",
    });

    await applyInfobipProbeReports({
      results: [
        {
          messageId: "sms-probe-ABC234-u1",
          status: { groupName: "UNDELIVERABLE", description: "Absent subscriber" },
        },
      ],
    });
    // Um status final novo (falha) substitui o anterior; só não final não sobrescreve.
    expect(fake.admin.rows("sms_route_probes")[0].delivery_status).toBe("failed");
    expect(fake.admin.rows("sms_route_probes")[0].error).toBe("Absent subscriber");
  });

  it("conta os relatórios que não casaram com envio das casas", () => {
    expect(unmatchedReportCount({ received: 3, matched: 1, ignored: 1 })).toBe(1);
    expect(unmatchedReportCount({ received: 2, matched: 2, ignored: 0 })).toBe(0);
    // Formato desconhecido: tenta as sondas (o prefixo filtra sem banco).
    expect(unmatchedReportCount(undefined)).toBe(1);
    // Com a lista dos que não casaram, vale a lista.
    expect(
      unmatchedReportCount({ received: 2, matched: 0, ignored: 0, unmatchedMessageIds: [] }),
    ).toBe(0);
  });

  it("só aplica os relatórios que não casaram com envio das casas", async () => {
    fake.admin.rows("sms_route_probes").push({
      id: "pj",
      provider_message_id: "sms-probe-XYZ234-u2",
      idempotency_key: "sms-probe-XYZ234-u2",
      delivery_status: null,
    });
    const body = { results: [{ messageId: "sms-probe-XYZ234-u2", status: { groupName: "DELIVERED" } }] };
    expect(await applyInfobipProbeReports(body, [])).toBe(0);
    expect(unmatchedMessageIdsOf({ unmatchedMessageIds: ["sms-probe-XYZ234-u2", 3] })).toEqual([
      "sms-probe-XYZ234-u2",
    ]);
    expect(unmatchedMessageIdsOf({ received: 1 })).toBeNull();
    expect(await applyInfobipProbeReports(body, ["sms-probe-XYZ234-u2"])).toBe(1);
  });
});
