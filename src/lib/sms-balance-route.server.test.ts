// Saldo seguindo a rota de SMS ativa (Short Brasil pelo painel, Infobip pela API).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ admin: null as unknown as ReturnType<typeof createFakeDb> }));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createFakeDb } = await import("@/lib/sms-bulk.test-support");
  fake.admin = createFakeDb();
  return { supabaseAdmin: fake.admin.client };
});

const SB_ID = "00000000-0000-4000-a000-00000000a001";
const INFOBIP_ID = "00000000-0000-4000-a000-00000000a002";

const route = vi.hoisted(() => ({ defaultId: "00000000-0000-4000-a000-00000000a001" }));

const infobipAccount = {
  id: "00000000-0000-4000-a000-00000000a002",
  provider: "infobip",
  label: "Infobip (padrão)",
  ownerTenantId: null,
  baseUrl: "https://xyz.api.infobip.com",
  apiKey: "chave",
  voiceFrom: "",
  smsFrom: "",
};

vi.mock("@/lib/provider-accounts.server", () => ({
  DEFAULT_SHORT_BRASIL_ACCOUNT_ID: "00000000-0000-4000-a000-00000000a001",
  DEFAULT_INFOBIP_ACCOUNT_ID: "00000000-0000-4000-a000-00000000a002",
  ENV_ACCOUNT_IDS: new Set([
    "00000000-0000-4000-a000-00000000a001",
    "00000000-0000-4000-a000-00000000a002",
  ]),
  ProviderAccountUnavailableError: class extends Error {},
  infobipConfigured: (a: { baseUrl: string; apiKey: string }) => Boolean(a.baseUrl && a.apiKey),
  platformDefaultAccountId: vi.fn(async () => route.defaultId),
  loadProviderAccountForAdmin: vi.fn(async (id: string) =>
    id === "00000000-0000-4000-a000-00000000a002"
      ? infobipAccount
      : { id, provider: "short_brasil", label: "Short Brasil (padrão)", ownerTenantId: null },
  ),
}));

import { createFakeDb } from "@/lib/sms-bulk.test-support";

import {
  latestBalanceCheckFor,
  loadBalanceOverview,
  loadBalanceStatus,
  readInfobipBalance,
  runSmsBalanceCheck,
} from "./sms-balance.server";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const fetchMock = vi.fn();

beforeEach(() => {
  fake.admin.reset();
  route.defaultId = SB_ID;
  fake.admin.rows("billing_price_book").push(
    { item: "sms", provider_unit_cost: 0.08, valid_from: "2026-01-01T00:00:00.000Z" },
    { item: "sms", provider_unit_cost: 0.059, valid_from: "2026-11-01T00:00:00.000Z" },
    // Preço futuro não vale ainda.
    { item: "sms", provider_unit_cost: 0.5, valid_from: "2027-06-01T00:00:00.000Z" },
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("readInfobipBalance", () => {
  it("consulta /account/1/balance com a chave e estima os SMS", async () => {
    fetchMock.mockResolvedValueOnce(json({ balance: 1180, currency: "BRL" }));
    const read = await readInfobipBalance(infobipAccount as never, 0.059);
    expect(read).toMatchObject({
      result: "ok",
      shortcodeSms: 20000,
      amount: 1180,
      currency: "BRL",
      unitCost: 0.059,
      error: null,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://xyz.api.infobip.com/account/1/balance");
    expect(init.headers.Authorization).toBe("App chave");
  });

  it("chave recusada e sem permissão de saldo viram acesso recusado", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 401));
    expect((await readInfobipBalance(infobipAccount as never, 0.059)).result).toBe("login_failed");
    fetchMock.mockResolvedValueOnce(json({}, 403));
    const read = await readInfobipBalance(infobipAccount as never, 0.059);
    expect(read.result).toBe("login_failed");
    expect(read.error).toContain("permissão para consultar o saldo");
  });

  it("erro de rede e resposta sem saldo não lançam", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET"));
    expect(await readInfobipBalance(infobipAccount as never, 0.059)).toMatchObject({
      result: "error",
      error: "ECONNRESET",
    });
    fetchMock.mockResolvedValueOnce(json({ nada: true }));
    expect((await readInfobipBalance(infobipAccount as never, 0.059)).result).toBe("read_failed");
  });

  it("conta sem chave não chama a Infobip", async () => {
    const read = await readInfobipBalance({ ...infobipAccount, apiKey: "" } as never, 0.059);
    expect(read.result).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("runSmsBalanceCheck segue a rota ativa", () => {
  it("com a Infobip como rota grava dinheiro, estimativa, custo e a rota", async () => {
    route.defaultId = INFOBIP_ID;
    fetchMock.mockResolvedValueOnce(json({ balance: 59, currency: "BRL" }));

    const read = await runSmsBalanceCheck(NOW);

    expect(read).toMatchObject({ provider: "infobip", result: "ok", shortcodeSms: 1000 });
    expect(fake.admin.rows("sms_balance_checks")[0]).toMatchObject({
      provider: "infobip",
      provider_account_id: INFOBIP_ID,
      balance_amount: 59,
      currency: "BRL",
      unit_cost: 0.059,
      shortcode_sms: 1000,
    });

    const status = await loadBalanceStatus(new Date());
    expect(status.provider).toBe("infobip");
    expect(status.amount).toBe(59);
    expect(status.level).toBe("low");
  });

  it("com a Short Brasil como rota lê o painel e não chama a Infobip", async () => {
    const read = await runSmsBalanceCheck(NOW);
    // Sem login do painel no ambiente de teste: registra o erro, como antes.
    expect(read).toMatchObject({ provider: "short_brasil", result: "error" });
    expect(String(read.error)).toContain("SHORT_BRASIL_PAINEL_USUARIO");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fake.admin.rows("sms_balance_checks")[0]).toMatchObject({
      provider: "short_brasil",
      provider_account_id: SB_ID,
    });
  });

  it("lê a conta pedida mesmo sem ser a rota (cartão Rota de SMS)", async () => {
    fetchMock.mockResolvedValueOnce(json({ balance: 10, currency: "BRL" }));
    const read = await runSmsBalanceCheck(NOW, { accountId: INFOBIP_ID });
    expect(read.provider).toBe("infobip");
    // A rota continua Short Brasil: a leitura da Infobip não vira o saldo dela.
    const status = await loadBalanceStatus(new Date());
    expect(status.provider).toBe("short_brasil");
    expect(status.balance).toBeNull();
    expect((await latestBalanceCheckFor(INFOBIP_ID, SB_ID))?.balance_amount).toBe(10);
  });

  it("sem a migração nova grava a leitura da Short Brasil do jeito antigo", async () => {
    fake.admin.failNext("sms_balance_checks", "insert", "column \"provider\" does not exist", "42703");
    await runSmsBalanceCheck(NOW);
    const [row] = fake.admin.rows("sms_balance_checks");
    expect(row.provider).toBeUndefined();
    expect(row.result).toBe("error");
  });

  it("sem a migração nova não grava a Infobip como se fosse Short Brasil", async () => {
    route.defaultId = INFOBIP_ID;
    fetchMock.mockResolvedValueOnce(json({ balance: 59, currency: "BRL" }));
    fake.admin.failNext("sms_balance_checks", "insert", "column \"provider\" does not exist", "42703");
    await expect(runSmsBalanceCheck(NOW)).rejects.toThrow(/20261231104200/);
    expect(fake.admin.rows("sms_balance_checks")).toHaveLength(0);
  });
});

describe("latestBalanceCheckFor", () => {
  it("leituras antigas sem conta contam para a Short Brasil env", async () => {
    fake.admin.rows("sms_balance_checks").push({
      checked_at: "2026-12-14T17:00:00.000Z",
      result: "ok",
      shortcode_sms: 4321,
      error: null,
      provider_account_id: null,
    });
    expect((await latestBalanceCheckFor(SB_ID, SB_ID))?.shortcode_sms).toBe(4321);
    expect(await latestBalanceCheckFor(INFOBIP_ID, SB_ID)).toBeNull();
  });
});

describe("loadBalanceOverview", () => {
  it("diz qual é a rota e o que falta configurar", async () => {
    const authAdmin = fake.admin.client as unknown as {
      auth?: { admin: { listUsers: () => Promise<unknown> } };
    };
    authAdmin.auth = {
      admin: { listUsers: async () => ({ data: { users: [] }, error: null }) },
    };
    route.defaultId = INFOBIP_ID;
    const overview = await loadBalanceOverview(NOW);
    expect(overview.route).toMatchObject({ provider: "infobip", label: "Infobip" });
    expect(overview.configured).toBe(true);
    expect(overview.configHint).toBeNull();

    route.defaultId = SB_ID;
    const sb = await loadBalanceOverview(NOW);
    expect(sb.route.label).toBe("Short Brasil");
    expect(sb.configured).toBe(false);
    expect(sb.configHint).toContain("SHORT_BRASIL_PAINEL_USUARIO");
  });
});
