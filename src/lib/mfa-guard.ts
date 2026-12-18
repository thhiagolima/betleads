/**
 * 2FA obrigatório no servidor: toda server function chamada com um token que
 * não passou pelo código do Google Authenticator (aal1) é recusada.
 *
 * Roda como middleware global (src/start.ts) para cobrir todas as server
 * functions sem tocar em `requireSupabaseAuth`, que é gerado pelo Lovable.
 * Aqui o token só é decodificado: a assinatura é conferida pelo
 * `requireSupabaseAuth` sobre o mesmo header, então um token forjado com
 * `aal2` não passa por lá.
 */

export const MFA_REQUIRED_ERROR = "MFA_REQUIRED";
/** A sessão do token foi apagada (revogada/desativada): o navegador sai na hora. */
export const SESSION_REVOKED_ERROR = "SESSION_REVOKED";

/** Não exigem login: nem o código nem a sessão viva são conferidos nelas. */
export const PUBLIC_SERVER_FNS: ReadonlySet<string> = new Set([
  "getMcpEnabled",
  "lookupUnsubscribe",
  "confirmUnsubscribe",
]);

/**
 * Server functions liberadas sem o código:
 * - changeInitialPassword: a senha inicial é trocada antes do 2FA (o login
 *   seguinte volta em aal1 de qualquer forma);
 * - as públicas, que não exigem login e podem ser chamadas com a sessão de
 *   quem ainda está na tela do código (o navegador manda o token sempre).
 */
export const MFA_EXEMPT_SERVER_FNS: ReadonlySet<string> = new Set([
  "changeInitialPassword",
  ...PUBLIC_SERVER_FNS,
]);

/** Token do header `Authorization: Bearer …`, ou null. */
export function bearerToken(header: string | null | undefined): string | null {
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice(7).trim() || null;
}

export type JwtClaims = {
  sub?: string;
  aal?: string;
  app_metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

/** Só decodifica o payload (sem conferir assinatura). */
export function decodeJwtClaims(token: string | null | undefined): JwtClaims | null {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const claims: unknown = JSON.parse(atob(padded));
    return claims && typeof claims === "object" ? (claims as JwtClaims) : null;
  } catch {
    return null;
  }
}

/** Logins de demonstração são recriados por script e ficam fora do 2FA. */
export function isDemoClaims(claims: JwtClaims | null): boolean {
  return claims?.app_metadata?.is_demo_user === true;
}

export function claimsSatisfyMfa(claims: JwtClaims | null): boolean {
  return claims?.aal === "aal2" || isDemoClaims(claims);
}

/**
 * "allow" ou "deny" para uma chamada de server function. Sem token, deixa
 * passar: as que exigem login falham no `requireSupabaseAuth`.
 */
export function serverFnMfaDecision(input: {
  authorization: string | null;
  fnName: string | null | undefined;
}): "allow" | "deny" {
  if (input.fnName && MFA_EXEMPT_SERVER_FNS.has(input.fnName)) return "allow";
  const token = bearerToken(input.authorization);
  if (!token) return "allow";
  return claimsSatisfyMfa(decodeJwtClaims(token)) ? "allow" : "deny";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

/** O erro chega ao navegador; a mensagem é para o operador. */
export function isMfaRequiredError(err: unknown): boolean {
  return errorMessage(err).includes(MFA_REQUIRED_ERROR);
}

export function isSessionRevokedError(err: unknown): boolean {
  return errorMessage(err).includes(SESSION_REVOKED_ERROR);
}
