import { describe, expect, it } from "vitest";

import type { BalanceStatus } from "@/lib/sms-balance";

import { balanceChip } from "./sms-balance-chip";

/** Intl separa "R$" do número com espaço não separável. */
const plain = (text: string) => text.replace(/\s/g, " ");

const base: BalanceStatus = {
  level: "ok",
  provider: "short_brasil",
  providerLabel: "Short Brasil",
  smsEstimated: false,
  amount: null,
  currency: null,
  unitCost: null,
  balance: 99993,
  balanceAt: "2026-11-23T23:15:00Z",
  threshold: 20000,
  emptySince: null,
  lastCheckAt: "2026-11-23T23:15:00Z",
  lastError: null,
  unreadable: false,
  lastReadAt: "2026-11-23T23:15:00Z",
};

describe("saldo no header", () => {
  it("mostra o número com milhar e explica de onde vem", () => {
    const chip = balanceChip(base);
    expect(chip.label).toBe("Saldo Short Brasil");
    expect(chip.text).toBe("99.993");
    expect(chip.tone).toBe("ok");
    expect(chip.title).toContain("avisa com 20.000 SMS ou menos");
  });

  it("muda de cor abaixo do limite e zerado", () => {
    expect(balanceChip({ ...base, level: "low", balance: 15000 }).tone).toBe("low");
    expect(balanceChip({ ...base, level: "empty", balance: -27 }).text).toBe("-27");
    expect(balanceChip({ ...base, level: "empty", balance: -27 }).tone).toBe("empty");
  });

  it("sem leitura recente não mostra número velho", () => {
    const chip = balanceChip({ ...base, level: "unknown", balance: null, unreadable: true });
    expect(chip.text).toBe("sem leitura");
    expect(chip.tone).toBe("unknown");
  });

  it("Infobip: mostra o dinheiro e a estimativa em SMS, do mesmo jeito para quem acompanha", () => {
    const chip = balanceChip({
      ...base,
      provider: "infobip",
      providerLabel: "Infobip",
      smsEstimated: true,
      amount: 1180,
      currency: "BRL",
      unitCost: 0.059,
      balance: 20000,
      level: "low",
    });
    expect(chip.label).toBe("Saldo Infobip");
    expect(plain(chip.text)).toBe("R$ 1.180,00 (cerca de 20.000 SMS)");
    expect(chip.tone).toBe("low");
    expect(chip.title).toContain("Saldo da conta padrão da Infobip");
    expect(plain(chip.title)).toContain("R$ 0,059 por SMS");
    expect(chip.title).not.toContain("Short Brasil");
  });

  it("Infobip em outra moeda mostra só o dinheiro e diz por quê", () => {
    const chip = balanceChip({
      ...base,
      provider: "infobip",
      providerLabel: "Infobip",
      smsEstimated: true,
      amount: 50,
      currency: "EUR",
      balance: null,
    });
    expect(chip.text).toMatch(/^€\s?50,00$/);
    expect(chip.title).toContain("em EUR");
  });

  it("Infobip sem leitura nomeia a Infobip", () => {
    const chip = balanceChip({
      ...base,
      provider: "infobip",
      providerLabel: "Infobip",
      level: "unknown",
      balance: null,
      unreadable: true,
    });
    expect(chip.text).toBe("sem leitura");
    expect(chip.title).toContain("da Infobip");
  });
});
