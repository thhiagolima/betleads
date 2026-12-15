// Nome da rota de SMS da plataforma para as telas (saldo, teste da rota,
// alertas). Puro: importável no cliente.

export type SmsRouteProvider = "short_brasil" | "infobip";

const LABELS: Record<SmsRouteProvider, string> = {
  short_brasil: "Short Brasil",
  infobip: "Infobip",
};

/** "Short Brasil" / "Infobip"; valor desconhecido ou vazio = Short Brasil (leituras antigas). */
export function smsRouteLabel(provider: string | null | undefined): string {
  return LABELS[provider as SmsRouteProvider] ?? LABELS.short_brasil;
}

/** Onde a pessoa confere o saldo por fora: "painel da Short Brasil" / "portal da Infobip". */
export function smsRoutePanelName(provider: string | null | undefined): string {
  return provider === "infobip" ? "portal da Infobip" : "painel da Short Brasil";
}

export function asSmsRouteProvider(value: unknown): SmsRouteProvider | null {
  return value === "short_brasil" || value === "infobip" ? value : null;
}
