import { describe, expect, it } from "vitest";

import {
  BALANCE_STALE_AFTER_MS,
  balanceBanner,
  computeBalanceStatus,
  estimateNote,
  estimateSmsFromBalance,
  formatBalance,
  parseInfobipBalance,
  parseShortcodeBalance,
  statusBalanceText,
  type BalanceCheckRow,
} from "./sms-balance";

// Resposta real do painel (rs=atualiza_box_shortcode), 21/11/2026.
const PANEL_BODY =
  "+:var res = '<h4 class=\\\"widgettitle nomargin\\\">SMS SHORTCODE</h4>\\r\\n\t\t\t<div class=\\\"widgetcontent bordered\\\">\\r\\n\t\t\t\t\t<small><strong>SALDO DISPONÍVEL: -27 SMS(s) </strong> (-0.00082789173383446% DA SUA FRANQUIA)</small>'; res;";

describe("parseShortcodeBalance", () => {
  it("lê o saldo negativo da resposta real", () => {
    expect(parseShortcodeBalance(PANEL_BODY)).toBe(-27);
  });

  it("lê milhar com ponto e acento perdido na decodificação", () => {
    expect(parseShortcodeBalance("SALDO DISPON�VEL: 12.345 SMS(s)")).toBe(12345);
    expect(parseShortcodeBalance("SALDO DISPONÍVEL: 0 SMS(s)")).toBe(0);
  });

  it("devolve null sem o texto do saldo (ex.: página de login)", () => {
    expect(parseShortcodeBalance("<form id=\"loginform\">")).toBeNull();
  });
});

const NOW = new Date("2026-11-21T21:30:00Z");
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
const ok = (minutesAgo: number, sms: number): BalanceCheckRow => ({
  checked_at: at(minutesAgo),
  result: "ok",
  shortcode_sms: sms,
  error: null,
});
const fail = (minutesAgo: number): BalanceCheckRow => ({
  checked_at: at(minutesAgo),
  result: "login_failed",
  shortcode_sms: null,
  error: "O painel recusou o login.",
});

describe("computeBalanceStatus", () => {
  it("saldo acima do limite não avisa", () => {
    const status = computeBalanceStatus([ok(5, 5000)], 1000, NOW);
    expect(status.level).toBe("ok");
    expect(balanceBanner(status)).toBeNull();
  });

  it("no limite ou abaixo avisa saldo acabando", () => {
    const status = computeBalanceStatus([ok(5, 1000)], 1000, NOW);
    expect(status.level).toBe("low");
    expect(balanceBanner(status)).toBe("low");
  });

  it("zerado ou negativo: sem saldo desde a primeira leitura zerada da sequência", () => {
    const status = computeBalanceStatus([ok(5, -27), ok(20, 0), ok(35, 800), ok(50, 4000)], 1000, NOW);
    expect(status.level).toBe("empty");
    expect(status.balance).toBe(-27);
    expect(status.emptySince).toBe(at(20));
    expect(balanceBanner(status)).toBe("empty");
  });

  it("uma falha isolada mantém o último saldo lido", () => {
    const status = computeBalanceStatus([fail(2), ok(17, 500)], 1000, NOW);
    expect(status.level).toBe("low");
    expect(status.lastError).toBe("O painel recusou o login.");
    expect(status.unreadable).toBe(false);
  });

  it("leitura velha não vale; falhas seguidas acusam que não dá para ler", () => {
    const staleMin = BALANCE_STALE_AFTER_MS / 60_000;
    const status = computeBalanceStatus(
      [fail(2), fail(17), fail(32), ok(staleMin + 5, 500)],
      1000,
      NOW,
    );
    expect(status.level).toBe("unknown");
    expect(status.balance).toBeNull();
    expect(status.unreadable).toBe(true);
    expect(balanceBanner(status)).toBe("unreadable");
  });

  it("sem leitura nenhuma (cron parado) acusa que não dá para ler", () => {
    const status = computeBalanceStatus([], 20000, NOW);
    expect(status.unreadable).toBe(true);
    expect(balanceBanner(status)).toBe("unreadable");
  });

  it("última leitura boa mas velha (cron parado) também acusa e diz desde quando", () => {
    const staleMin = BALANCE_STALE_AFTER_MS / 60_000;
    const status = computeBalanceStatus([ok(staleMin + 60, 71482)], 20000, NOW);
    expect(status.level).toBe("unknown");
    expect(status.lastReadAt).toBe(at(staleMin + 60));
    expect(balanceBanner(status)).toBe("unreadable");
  });
});

/** Intl separa "R$" do número com espaço não separável. */
const plain = (text: string) => text.replace(/\s/g, " ");
const INFOBIP_ID = "00000000-0000-4000-a000-00000000a002";
const SB_ID = "00000000-0000-4000-a000-00000000a001";
const infobip = (minutesAgo: number, amount: number, currency = "BRL"): BalanceCheckRow => ({
  checked_at: at(minutesAgo),
  result: "ok",
  shortcode_sms: estimateSmsFromBalance(amount, currency, 0.059),
  error: null,
  provider: "infobip",
  provider_account_id: INFOBIP_ID,
  balance_amount: amount,
  currency,
  unit_cost: 0.059,
});
const INFOBIP_ROUTE = { provider: "infobip" as const, accountId: INFOBIP_ID };

describe("saldo da Infobip", () => {
  it("lê { balance, currency } da API", () => {
    expect(parseInfobipBalance({ balance: 47.79, currency: "brl" })).toEqual({
      amount: 47.79,
      currency: "BRL",
    });
    expect(parseInfobipBalance({ balance: "12.5" })).toEqual({ amount: 12.5, currency: "BRL" });
    expect(parseInfobipBalance({ requestError: {} })).toBeNull();
    expect(parseInfobipBalance(null)).toBeNull();
  });

  it("estima SMS só em reais e com custo cadastrado", () => {
    expect(estimateSmsFromBalance(1180, "BRL", 0.059)).toBe(20000);
    expect(estimateSmsFromBalance(1, "BRL", 0.059)).toBe(16);
    expect(estimateSmsFromBalance(100, "EUR", 0.059)).toBeNull();
    expect(estimateSmsFromBalance(100, "BRL", null)).toBeNull();
    expect(estimateSmsFromBalance(100, "BRL", 0)).toBeNull();
  });

  it("compara a estimativa em SMS com o limite", () => {
    const status = computeBalanceStatus([infobip(5, 1000)], 20000, NOW, INFOBIP_ROUTE);
    expect(status.provider).toBe("infobip");
    expect(status.providerLabel).toBe("Infobip");
    expect(status.balance).toBe(16949);
    expect(status.amount).toBe(1000);
    expect(status.level).toBe("low");
    expect(plain(statusBalanceText(status))).toBe("R$ 1.000,00 (cerca de 16.949 SMS)");
    expect(plain(estimateNote(status) ?? "")).toContain("R$ 0,059 por SMS");
  });

  it("zerado na Infobip avisa sem saldo desde a primeira leitura zerada", () => {
    const status = computeBalanceStatus(
      [infobip(5, -0.5), infobip(20, 0), infobip(35, 300)],
      20000,
      NOW,
      INFOBIP_ROUTE,
    );
    expect(status.level).toBe("empty");
    expect(status.emptySince).toBe(at(20));
  });

  it("outra moeda: mostra o dinheiro, sem estimativa e sem o limite em SMS", () => {
    const status = computeBalanceStatus([infobip(5, 30, "EUR")], 20000, NOW, INFOBIP_ROUTE);
    expect(status.balance).toBeNull();
    expect(status.level).toBe("ok");
    expect(statusBalanceText(status)).toMatch(/^€\s?30,00$/);
    expect(estimateNote(status)).toContain("em EUR");
  });

  it("depois de trocar a rota, as leituras da outra não contam", () => {
    const rows = [infobip(5, 5000), ok(10, 0)];
    const onInfobip = computeBalanceStatus(rows, 20000, NOW, INFOBIP_ROUTE);
    expect(onInfobip.level).toBe("ok");
    const onShortBrasil = computeBalanceStatus(rows, 20000, NOW, {
      provider: "short_brasil",
      accountId: SB_ID,
    });
    // Leitura antiga sem conta gravada vale para a Short Brasil.
    expect(onShortBrasil.level).toBe("empty");
    expect(onShortBrasil.providerLabel).toBe("Short Brasil");
    // Infobip sem nenhuma leitura própria: sem leitura, nunca o saldo da Short Brasil.
    const fresh = computeBalanceStatus([ok(5, 9000)], 20000, NOW, INFOBIP_ROUTE);
    expect(fresh.unreadable).toBe(true);
    expect(fresh.balance).toBeNull();
  });

  it("formatBalance da tabela de leituras", () => {
    expect(formatBalance({ provider: "short_brasil", sms: 3210, amount: null, currency: null })).toBe(
      "3.210 SMS",
    );
    expect(formatBalance({ provider: null, sms: null, amount: null, currency: null })).toBe("—");
    expect(plain(formatBalance({ provider: "infobip", sms: null, amount: 12.3, currency: "BRL" }))).toBe(
      "R$ 12,30",
    );
  });
});
