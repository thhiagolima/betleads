// Saldo e teste da rota de UMA conta de SMS (Short Brasil ou Infobip), para o
// cartão "Rota de SMS" do admin (Canais): mostra, para cada conta que pode ser
// a rota, a última leitura de saldo e o último SMS de controle, inclusive da
// conta que ainda não é a rota ativa.

import { DEFAULT_SHORT_BRASIL_ACCOUNT_ID } from "@/lib/provider-accounts.server";

import { latestBalanceCheckFor } from "./sms-balance.server";
import { latestProbeFor, type ProbeHistoryRow } from "./sms-route-probe.server";
import type { BalanceCheckRow } from "./sms-balance";
import { asSmsRouteProvider, type SmsRouteProvider } from "./sms-route-label";

export type SmsAccountMonitor = {
  accountId: string;
  /**
   * Última leitura de saldo desta conta (qualquer resultado; `result` diz se
   * deu certo). Saldo: `shortcode_sms` (SMS; na Infobip é a estimativa) e,
   * na Infobip, `balance_amount` + `currency`. Para texto use formatBalance
   * de "@/lib/sms-balance". null = nunca lida (30 dias).
   */
  balance: (BalanceCheckRow & { provider: SmsRouteProvider | null }) | null;
  /**
   * Último SMS de controle enviado por esta conta: `result` no envio
   * (accepted/no_balance/auth_error/error), `delivery_status` do callback
   * (delivered/failed/sent/null), `sent_at`, `delivered_at`. null = nenhum.
   */
  probe: ProbeHistoryRow | null;
};

/** Última leitura de saldo e último teste da rota de uma conta de SMS. */
export async function loadSmsAccountMonitor(accountId: string): Promise<SmsAccountMonitor> {
  const [balance, probe] = await Promise.all([
    latestBalanceCheckFor(accountId, DEFAULT_SHORT_BRASIL_ACCOUNT_ID),
    latestProbeFor(accountId),
  ]);
  return {
    accountId,
    balance: balance
      ? { ...balance, provider: asSmsRouteProvider(balance.provider) ?? (balance.balance_amount != null ? "infobip" : "short_brasil") }
      : null,
    probe,
  };
}
