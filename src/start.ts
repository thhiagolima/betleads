import { createStart, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";
import { captureServerException } from "./lib/observability/sentry.server";
import { attachSupabaseAuth } from "@/integrations/supabase/auth-attacher";
import {
  bearerToken,
  isSessionRevokedError,
  MFA_REQUIRED_ERROR,
  PUBLIC_SERVER_FNS,
  serverFnMfaDecision,
  SESSION_REVOKED_ERROR,
} from "@/lib/mfa-guard";

const errorMiddleware = createMiddleware().server(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    captureServerException(error, { job: "request" });
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// 2FA obrigatório: nenhuma server function aceita sessão que não digitou o
// código do Google Authenticator (aal1). E sessão revogada para na hora, sem
// esperar o token expirar. Ver src/lib/mfa-guard.ts e session-alive.server.ts.
const requireMfaMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    // Sessão revogada no servidor: sai só neste navegador e volta ao login.
    const result = await next();
    if (isSessionRevokedError((result as { error?: unknown }).error)) {
      const { supabase } = await import("@/integrations/supabase/client");
      await supabase.auth.signOut({ scope: "local" }).catch(() => {});
    }
    return result;
  })
  .server(async ({ next, serverFnMeta }) => {
    const { getRequest } = await import("@tanstack/react-start/server");
    const authorization = getRequest()?.headers.get("authorization") ?? null;
    const fnName = serverFnMeta?.name;
    if (serverFnMfaDecision({ authorization, fnName }) === "deny") {
      throw new Error(
        `${MFA_REQUIRED_ERROR}: confirme o código do Google Authenticator para continuar.`,
      );
    }
    const token = bearerToken(authorization);
    if (token && !(fnName && PUBLIC_SERVER_FNS.has(fnName))) {
      const { isSessionAlive } = await import("@/lib/session-alive.server");
      if ((await isSessionAlive(token)) === false) {
        throw new Error(`${SESSION_REVOKED_ERROR}: sua sessão foi encerrada. Entre de novo.`);
      }
    }
    return next();
  });

export const startInstance = createStart(() => ({
  requestMiddleware: [errorMiddleware],
  functionMiddleware: [attachSupabaseAuth, requireMfaMiddleware],
}));
