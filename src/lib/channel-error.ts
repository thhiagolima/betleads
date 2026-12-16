const TECHNICAL_DETAIL =
  /infobip|short\s*brasil|smtp|provider|provedor|endpoint|callback|webhook|api[_ -]?key|token|credential|credencial|\.env|http\s*\d{3}|https?:\/\/|econn|enotfound|timeout/i;

/**
 * Mensagens sobre a conta própria da casa ("Sua conta de SMS recusou…",
 * ownProviderSendRefusedMessage): o detalhe é da conta DELA, então passa.
 */
const OWN_ACCOUNT_MESSAGE = /^Sua conta de (SMS|Voz|E-mail) /;

export function tenantSafeChannelError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/PAUSA_TRAVADA_PLATAFORMA/.test(message)) {
    return "Esta pausa foi feita pela BetLeads por um problema na rota de envio. Só a BetLeads pode retomar.";
  }
  if (OWN_ACCOUNT_MESSAGE.test(message)) return message;
  if (!message || TECHNICAL_DETAIL.test(message)) {
    return "Não foi possível concluir a operação do canal. Tente novamente ou contate o suporte.";
  }
  return message;
}
