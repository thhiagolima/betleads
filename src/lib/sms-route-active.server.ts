// Rota de SMS ativa da plataforma: a conta padrão do canal 'sms'
// (platform_channel_defaults, escolhida pelo super admin; Short Brasil ou
// Infobip). O saldo (sms-balance.server.ts), o teste da rota
// (sms-route-probe.server.ts) e os alertas da saúde da plataforma seguem esta
// conta, então trocar a rota troca também o que é monitorado.

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  DEFAULT_INFOBIP_ACCOUNT_ID,
  DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
  ProviderAccountUnavailableError,
  loadProviderAccountForAdmin,
  platformDefaultAccountId,
  type SmsAccount,
} from "@/lib/provider-accounts.server";

import { asSmsRouteProvider, type SmsRouteProvider } from "./sms-route-label";

const db = () => supabaseAdmin as any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Conta (com credenciais) da rota de SMS ativa. Lança se a padrão não for uma conta de SMS. */
export async function activeSmsRouteAccount(): Promise<SmsAccount> {
  return smsAccountById(await platformDefaultAccountId("sms"));
}

/** Conta de SMS pelo id, lida direto do banco (qualquer status). */
export async function smsAccountById(accountId: string): Promise<SmsAccount> {
  const account = await loadProviderAccountForAdmin(accountId);
  if (account.provider !== "short_brasil" && account.provider !== "infobip") {
    throw new ProviderAccountUnavailableError(`A conta "${account.label}" não envia SMS.`);
  }
  return account;
}

/**
 * Id e fornecedor da rota ativa, sem decifrar credenciais (para rótulos).
 * Falha ao ler: Short Brasil (o rótulo de sempre).
 */
export async function activeSmsRoute(): Promise<{ accountId: string; provider: SmsRouteProvider }> {
  try {
    const accountId = await platformDefaultAccountId("sms");
    if (accountId === DEFAULT_SHORT_BRASIL_ACCOUNT_ID) return { accountId, provider: "short_brasil" };
    if (accountId === DEFAULT_INFOBIP_ACCOUNT_ID) return { accountId, provider: "infobip" };
    const { data, error } = await db()
      .from("provider_accounts")
      .select("provider")
      .eq("id", accountId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return { accountId, provider: asSmsRouteProvider(data?.provider) ?? "short_brasil" };
  } catch (error) {
    console.error("[sms-route] rota ativa ilegível; usando Short Brasil no rótulo", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { accountId: DEFAULT_SHORT_BRASIL_ACCOUNT_ID, provider: "short_brasil" };
  }
}

/** Coluna que ainda não existe (migração 20261231104200 não aplicada). */
export function isMissingColumnError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string };
  if (e.code === "42703" || e.code === "PGRST204") return true;
  return /column .* (does not exist|could not find)|could not find the '.*' column/i.test(
    e.message ?? "",
  );
}
