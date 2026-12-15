// Saldo da rota de SMS ativa da plataforma (Short Brasil ou Infobip, a conta
// padrão do canal 'sms'). Short Brasil: lido do painel (a API não tem consulta
// de saldo), em SMS. Infobip: GET /account/1/balance, em dinheiro; a
// estimativa em SMS divide pelo custo do provedor por SMS (billing_price_book).
// Regras puras, sem acesso ao banco: o servidor (sms-balance.server.ts) busca
// as leituras e chama estas funções; a barra, o chip do header e o painel do
// admin importam os tipos. Não importar nada `*.server.ts` aqui.

import { smsRouteLabel, type SmsRouteProvider } from "./sms-route-label";

export const BALANCE_CHECK_INTERVAL_MINUTES = 15;
/** ~2 h 30 de folga no pico de envio (~8 mil SMS/h em 22/11). */
export const DEFAULT_LOW_THRESHOLD = 20000;
export const MAX_BALANCE_VIEWERS = 30;
/** Leitura mais velha que isso não vale como saldo atual (robô parado ou painel fora). */
export const BALANCE_STALE_AFTER_MS = 3 * BALANCE_CHECK_INTERVAL_MINUTES * 60_000;

export type BalanceCheckResult = "ok" | "login_failed" | "read_failed" | "error";

export type BalanceCheckRow = {
  checked_at: string;
  result: BalanceCheckResult;
  /** Saldo em SMS: lido (Short Brasil) ou estimado pelo dinheiro (Infobip em reais). */
  shortcode_sms: number | null;
  error: string | null;
  /** Rota lida (20261231104200). null = leitura antiga, sempre Short Brasil. */
  provider?: SmsRouteProvider | null;
  provider_account_id?: string | null;
  /** Saldo em dinheiro (Infobip). */
  balance_amount?: number | string | null;
  currency?: string | null;
  /** Custo do provedor por SMS usado na estimativa. */
  unit_cost?: number | string | null;
};

/** empty = zero ou negativo; low = até o limite; unknown = sem leitura recente. */
export type BalanceLevel = "ok" | "low" | "empty" | "unknown";

/** Rota cujo saldo vale agora (a conta padrão de SMS da plataforma). */
export type BalanceRoute = { provider: SmsRouteProvider; accountId: string | null };

export const SHORT_BRASIL_ROUTE: BalanceRoute = { provider: "short_brasil", accountId: null };

export type BalanceStatus = {
  level: BalanceLevel;
  /** Rota lida: "short_brasil" ou "infobip". */
  provider: SmsRouteProvider;
  /** "Short Brasil" / "Infobip", para os textos. */
  providerLabel: string;
  /**
   * Saldo em SMS da última leitura que deu certo (pode ser negativo). Na
   * Infobip é a estimativa (dinheiro ÷ custo por SMS); null quando o saldo
   * não está em reais ou não há custo cadastrado.
   */
  balance: number | null;
  /** O saldo em SMS é estimado a partir do dinheiro (Infobip). */
  smsEstimated: boolean;
  /** Saldo em dinheiro (Infobip). */
  amount: number | null;
  /** Moeda do saldo em dinheiro ("BRL", "EUR"...). */
  currency: string | null;
  /** Custo por SMS usado na estimativa (R$). */
  unitCost: number | null;
  /** Hora dessa leitura. */
  balanceAt: string | null;
  threshold: number;
  /** Desde quando as leituras seguidas mostram saldo zerado. */
  emptySince: string | null;
  lastCheckAt: string | null;
  /** Erro da última leitura quando ela falhou. */
  lastError: string | null;
  /**
   * Nenhuma leitura deu certo nos últimos BALANCE_STALE_AFTER_MS (painel
   * fora, login recusado ou o cron parado). Vale também sem leitura nenhuma:
   * em 23/11 o cron não existia e a barra ficou muda por 17 h sem saldo.
   */
  unreadable: boolean;
  /** Última leitura que deu certo, mesmo velha (para dizer desde quando não lê). */
  lastReadAt: string | null;
};

/**
 * Saldo de SMS shortcode na resposta do painel (chamada Sajax
 * `atualiza_box_shortcode` de rev-transferir.php), que traz um trecho de HTML
 * como `SALDO DISPONÍVEL: -27 SMS(s)`. null quando o texto não aparece.
 */
export function parseShortcodeBalance(body: string): number | null {
  const match = /SALDO\s+DISPON\S*VEL\s*:?\s*(-?\s*[\d.]+)\s*SMS/i.exec(body);
  if (!match) return null;
  // Ponto é separador de milhar no painel ("12.345"); SMS é sempre inteiro.
  const value = Number(match[1].replace(/[\s.]/g, ""));
  return Number.isFinite(value) ? value : null;
}

/** Resposta de GET /account/1/balance da Infobip: `{ balance, currency }`. */
export function parseInfobipBalance(body: unknown): { amount: number; currency: string } | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as Record<string, unknown>).balance;
  const amount = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(amount)) return null;
  const currency = (body as Record<string, unknown>).currency;
  return {
    amount,
    currency: typeof currency === "string" && currency.trim() ? currency.trim().toUpperCase() : "BRL",
  };
}

/**
 * SMS que o dinheiro paga ao custo do provedor. Só em reais (o custo é em
 * R$); outra moeda ou custo ausente = null (a tela mostra só o dinheiro).
 */
export function estimateSmsFromBalance(
  amount: number,
  currency: string | null,
  unitCost: number | null,
): number | null {
  if ((currency ?? "BRL").toUpperCase() !== "BRL") return null;
  if (unitCost == null || !Number.isFinite(unitCost) || unitCost <= 0) return null;
  return Math.trunc(amount / unitCost);
}

const num = (value: number | string | null | undefined): number | null => {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

/** A leitura é da rota ativa: pela conta quando gravada; leitura antiga = Short Brasil. */
export function rowMatchesRoute(row: BalanceCheckRow, route: BalanceRoute): boolean {
  if (row.provider_account_id && route.accountId) return row.provider_account_id === route.accountId;
  return (row.provider ?? "short_brasil") === route.provider;
}

/** Valor que decide zerado/positivo: SMS quando há, senão o dinheiro. */
function rowValue(row: BalanceCheckRow): number | null {
  return num(row.shortcode_sms) ?? num(row.balance_amount);
}

/** `rows` do mais novo para o mais velho; só contam as leituras da rota ativa. */
export function computeBalanceStatus(
  allRows: BalanceCheckRow[],
  threshold: number,
  now: Date,
  route: BalanceRoute = SHORT_BRASIL_ROUTE,
): BalanceStatus {
  const rows = allRows.filter((row) => rowMatchesRoute(row, route));
  const status: BalanceStatus = {
    level: "unknown",
    provider: route.provider,
    providerLabel: smsRouteLabel(route.provider),
    balance: null,
    smsEstimated: route.provider === "infobip",
    amount: null,
    currency: null,
    unitCost: null,
    balanceAt: null,
    threshold,
    emptySince: null,
    lastCheckAt: rows[0]?.checked_at ?? null,
    lastError: rows[0] && rows[0].result !== "ok" ? rows[0].error : null,
    unreadable: false,
    lastReadAt: null,
  };
  const nowMs = now.getTime();
  const read = rows.filter((row) => row.result === "ok" && rowValue(row) != null);
  const latest = read[0];
  const fresh = latest && nowMs - new Date(latest.checked_at).getTime() <= BALANCE_STALE_AFTER_MS;
  status.lastReadAt = latest?.checked_at ?? null;
  // Uma falha isolada não acusa: a leitura anterior ainda vale por BALANCE_STALE_AFTER_MS.
  status.unreadable = !fresh;
  if (!latest || !fresh) return status;

  const sms = num(latest.shortcode_sms);
  status.balance = sms;
  status.amount = num(latest.balance_amount);
  status.currency = latest.currency ?? (status.amount != null ? "BRL" : null);
  status.unitCost = num(latest.unit_cost);
  status.balanceAt = latest.checked_at;
  const value = rowValue(latest) as number;
  if (value <= 0) {
    status.level = "empty";
    for (const row of read) {
      if ((rowValue(row) as number) > 0) break;
      status.emptySince = row.checked_at;
    }
  } else if (sms != null && sms <= threshold) {
    status.level = "low";
  } else {
    // Sem estimativa em SMS (moeda estrangeira) o limite em SMS não se aplica.
    status.level = "ok";
  }
  return status;
}

/** "R$ 1.234,56" / "US$ 10,00"; moeda inválida vira "10,00 XYZ". */
export function formatMoney(amount: number, currency: string | null, maxDigits = 2): string {
  const code = (currency ?? "BRL").toUpperCase();
  const digits = { minimumFractionDigits: 2, maximumFractionDigits: Math.max(2, maxDigits) };
  try {
    return amount.toLocaleString("pt-BR", { style: "currency", currency: code, ...digits });
  } catch {
    return `${amount.toLocaleString("pt-BR", digits)} ${code}`;
  }
}

export const formatSms = (value: number) => `${value.toLocaleString("pt-BR")} SMS`;

/**
 * Saldo em texto: "3.210 SMS" (Short Brasil), "R$ 1.234,56 (cerca de 20.924
 * SMS)" (Infobip em reais) ou só o dinheiro (outra moeda).
 */
export function formatBalance(parts: {
  provider: SmsRouteProvider | null | undefined;
  sms: number | null;
  amount: number | null;
  currency: string | null;
}): string {
  if (parts.provider === "infobip" && parts.amount != null) {
    const money = formatMoney(parts.amount, parts.currency);
    return parts.sms != null ? `${money} (cerca de ${formatSms(parts.sms)})` : money;
  }
  return parts.sms != null ? formatSms(parts.sms) : "—";
}

/** Saldo do status em texto (ver formatBalance). */
export function statusBalanceText(status: BalanceStatus): string {
  return formatBalance({
    provider: status.provider,
    sms: status.balance,
    amount: status.amount,
    currency: status.currency,
  });
}

/**
 * Como a estimativa em SMS foi feita, para os textos de ajuda. null na Short
 * Brasil (o saldo já vem em SMS).
 */
export function estimateNote(status: BalanceStatus): string | null {
  if (status.provider !== "infobip") return null;
  if (status.amount == null) return null;
  if ((status.currency ?? "BRL") !== "BRL") {
    return `A Infobip informa o saldo em ${status.currency}; sem conversão para reais, não dá para estimar quantos SMS ele paga, e o aviso de saldo baixo só acende quando o saldo zera.`;
  }
  if (status.unitCost == null) {
    return "Sem o custo por SMS cadastrado na tabela de preços, não dá para estimar quantos SMS o saldo paga.";
  }
  return `Quantidade de SMS estimada dividindo o saldo pelo custo de ${formatMoney(status.unitCost, "BRL", 4)} por SMS (custo do provedor na tabela de preços).`;
}

/** Usuário do CRM que pode ser escolhido para ver o aviso (super admin já vê sempre). */
export type BalanceUserOption = { userId: string; email: string; nome: string; casas: string[] };

export type BalanceBannerKind = "empty" | "low" | "unreadable";

/** Barra do topo (null = nada a avisar). */
export function balanceBanner(status: BalanceStatus): BalanceBannerKind | null {
  if (status.level === "empty") return "empty";
  if (status.level === "low") return "low";
  if (status.unreadable) return "unreadable";
  return null;
}
