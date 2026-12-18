import type { Session } from "@supabase/supabase-js";

/** O que o AuthGate mostra depois que existe uma sessão. */
export type GateDecision = "force-password-change" | "mfa-challenge" | "mfa-enroll" | "authed";

type Aal = "aal1" | "aal2";

/** Lê o `aal` do access token (só decodifica; a assinatura é conferida no servidor). */
export function aalFromAccessToken(token: string | null | undefined): Aal | null {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const claims = JSON.parse(atob(padded)) as { aal?: unknown };
    return claims.aal === "aal2" ? "aal2" : claims.aal === "aal1" ? "aal1" : null;
  } catch {
    return null;
  }
}

/** Primeiro app autenticador já confirmado (fatores "unverified" são cadastros abandonados). */
export function verifiedTotpFactorId(session: Session): string | null {
  const factor = (session.user.factors ?? []).find(
    (f) => f.factor_type === "totp" && f.status === "verified",
  );
  return factor?.id ?? null;
}

/**
 * Ordem: troca de senha inicial → código do app (quem já cadastrou) →
 * cadastro obrigatório (papéis exigidos) → app. A troca de senha vem antes
 * porque ela revoga as sessões e faz login de novo (volta em aal1): com o
 * 2FA antes, a pessoa digitaria o código duas vezes.
 */
export function decideGate(input: {
  session: Session;
  /** null = ainda não se sabe (só é consultado quando não há fator). */
  mfaRequired: boolean | null;
}): GateDecision {
  const meta = input.session.user.app_metadata ?? {};
  // Demo logins são recriados por script e nunca configuram nada.
  if (meta.is_demo_user === true) return "authed";
  if (meta.force_password_change === true) return "force-password-change";
  if (aalFromAccessToken(input.session.access_token) === "aal2") return "authed";
  if (verifiedTotpFactorId(input.session)) return "mfa-challenge";
  if (input.mfaRequired) return "mfa-enroll";
  return "authed";
}

/** Precisa consultar os papéis? Só quando não há fator e a sessão já não está em aal2. */
export function needsRoleLookup(session: Session): boolean {
  const meta = session.user.app_metadata ?? {};
  if (meta.is_demo_user === true || meta.force_password_change === true) return false;
  if (aalFromAccessToken(session.access_token) === "aal2") return false;
  return verifiedTotpFactorId(session) === null;
}

/**
 * Chave do cache do react-query: muda quando muda a pessoa ou o nível (aal),
 * e não a cada renovação do token. Subir para aal2 limpa uma vez, para não
 * reaproveitar nada carregado antes do código.
 */
export function sessionCacheKey(session: Session | null): string | null {
  if (!session) return null;
  return `${session.user.id}:${aalFromAccessToken(session.access_token) ?? "?"}`;
}
