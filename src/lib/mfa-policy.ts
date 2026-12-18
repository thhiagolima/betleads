/**
 * Verificação em duas etapas (Google Authenticator / TOTP do Supabase).
 * Obrigatória para todos os acessos desde 18/12/2026, menos os logins de
 * demonstração. A tela fica no AuthGate (components/auth/auth-state.ts) e a
 * exigência no servidor em lib/mfa-guard.ts.
 */

/** Supabase devolve os erros de MFA em inglês; quem lê é o operador. */
export function mfaErrorMessage(err: unknown, failures = 1): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const msg = raw.toLowerCase();
  if (msg.includes("rate limit") || msg.includes("too many"))
    return "Muitas tentativas. Aguarde alguns minutos e tente de novo.";
  if (msg.includes("failed to fetch") || msg.includes("network"))
    return "Sem conexão com o servidor. Confira a internet e tente de novo.";
  if (msg.includes("expired") && msg.includes("challenge"))
    return "O tempo para digitar acabou. Digite o código que está aparecendo agora.";
  if (msg.includes("invalid") || msg.includes("totp") || msg.includes("code")) {
    if (failures >= 3)
      return "Ainda não funcionou? O horário do seu celular pode estar errado. Vá em Ajustes › Data e hora e ative Horário automático. Depois tente o código novo.";
    return "Código incorreto. Confira se está olhando o código do BETLEADS no app e digite o número que está aparecendo agora.";
  }
  return raw || "Não foi possível confirmar o código. Tente de novo.";
}

/** Agrupa a chave de 4 em 4 para quem digita no app. */
export function formatTotpSecret(secret: string): string {
  return secret
    .replace(/\s+/g, "")
    .replace(/(.{4})/g, "$1 ")
    .trim();
}

/** c•••@casa.com: quem tem mais de um acesso vê com qual está entrando. */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const [user, domain] = email.split("@");
  if (!domain) return email;
  return `${user.slice(0, 1)}•••@${domain}`;
}
