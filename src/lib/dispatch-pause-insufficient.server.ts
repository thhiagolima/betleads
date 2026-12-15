// Helper compartilhado: detecta resposta de "sem saldo" do provedor
// (HTTP 402, body com INSUFFICIENT_FUNDS da Short Brasil ou NOT_ENOUGH_CREDITS
// da Infobip) e pausa o canal em
// dispatch_pause_state pra todos os tenants, evitando queimar leads
// como "failed" quando o motor está com saldo zero no provedor.
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export function isInsufficientFunds(status: number | undefined, body: unknown): boolean {
  if (status === 402) return true;
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "").slice(0, 600);
  return /INSUFFICIENT_FUNDS|insufficient.?funds|NOT_ENOUGH_CREDITS|not\s+enough\s+credits?|sem\s+saldo|sem\s+cr[ée]dito|no\s+credit/i.test(
    text,
  );
}

const lastPauseAt: Record<string, number> = {};

/**
 * Pausa o canal para todas as casas. `providerName`: o provedor da conta que
 * ficou sem saldo (a rota de SMS da plataforma pode ser Short Brasil ou
 * Infobip); sem ele, o padrão histórico do canal.
 */
export async function pauseChannelForInsufficientFunds(
  channel: "sms" | "email" | "call",
  providerError: string,
  providerName?: string,
): Promise<void> {
  // Throttle: evita rajada de updates quando vários workers detectam ao mesmo tempo.
  const now = Date.now();
  if (lastPauseAt[channel] && now - lastPauseAt[channel] < 5_000) return;
  lastPauseAt[channel] = now;
  try {
    const provider = providerName ?? (channel === "sms" ? "Short Brasil" : "Infobip");
    await supabaseAdmin
      .from("dispatch_pause_state")
      .update({
        paused: true,
        paused_at: new Date().toISOString(),
        reason: `INSUFFICIENT_FUNDS ${provider} ${channel.toUpperCase()} — ${providerError.slice(0, 200)}`,
        updated_at: new Date().toISOString(),
      })
      .eq("channel", channel);
  } catch (e) {
    console.error("[pauseChannelForInsufficientFunds] falhou", channel, e);
  }
}
