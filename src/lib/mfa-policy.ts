/**
 * Verificação em duas etapas (Google Authenticator / TOTP do Supabase).
 *
 * F1: o 2FA é opcional para todos, exceto os papéis abaixo, que precisam
 * cadastrar o app antes de entrar. A carência por papel (admin/gestor 14 dias,
 * membro 30, expert opcional) e a exigência no servidor entram na F2
 * (docs/ESCOPO_2FA_GOOGLE_AUTHENTICATOR_2026-12-18.md).
 */
export const MFA_REQUIRED_ROLES: readonly string[] = ["super_admin"];

export function mfaRequiredForRoles(roles: readonly string[]): boolean {
  return roles.some((role) => MFA_REQUIRED_ROLES.includes(role));
}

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
