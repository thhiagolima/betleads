import type { Session } from "@supabase/supabase-js";
import { decodeJwtClaims } from "@/lib/mfa-guard";

/** O que o AuthGate mostra depois que existe uma sessão. */
export type GateDecision = "force-password-change" | "mfa-challenge" | "mfa-enroll" | "authed";

type Aal = "aal1" | "aal2";

/** Lê o `aal` do access token (só decodifica; a assinatura é conferida no servidor). */
export function aalFromAccessToken(token: string | null | undefined): Aal | null {
  const aal = decodeJwtClaims(token)?.aal;
  return aal === "aal2" || aal === "aal1" ? aal : null;
}

/** Primeiro app autenticador já confirmado (fatores "unverified" são cadastros abandonados). */
export function verifiedTotpFactorId(session: Session): string | null {
  const factor = (session.user.factors ?? []).find(
    (f) => f.factor_type === "totp" && f.status === "verified",
  );
  return factor?.id ?? null;
}

/**
 * O 2FA é obrigatório para todos (menos os logins de demonstração). Ordem:
 * troca de senha inicial → código do app (quem já cadastrou) → cadastro do
 * app (quem ainda não tem) → app. A troca de senha vem antes porque revoga as
 * sessões e faz login de novo (volta em aal1): com o 2FA antes, a pessoa
 * digitaria o código duas vezes.
 */
export function decideGate(session: Session): GateDecision {
  const meta = session.user.app_metadata ?? {};
  // Demo logins são recriados por script e nunca configuram nada.
  if (meta.is_demo_user === true) return "authed";
  if (meta.force_password_change === true) return "force-password-change";
  if (aalFromAccessToken(session.access_token) === "aal2") return "authed";
  if (verifiedTotpFactorId(session)) return "mfa-challenge";
  return "mfa-enroll";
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
