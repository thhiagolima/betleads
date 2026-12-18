import { createStart, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";
import { captureServerException } from "./lib/observability/sentry.server";
import { attachSupabaseAuth } from "@/integrations/supabase/auth-attacher";
import { MFA_REQUIRED_ERROR, serverFnMfaDecision } from "@/lib/mfa-guard";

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
// código do Google Authenticator (aal1). Ver src/lib/mfa-guard.ts.
const requireMfaMiddleware = createMiddleware({ type: "function" }).server(
  async ({ next, serverFnMeta }) => {
    const { getRequest } = await import("@tanstack/react-start/server");
    const decision = serverFnMfaDecision({
      authorization: getRequest()?.headers.get("authorization") ?? null,
      fnName: serverFnMeta?.name,
    });
    if (decision === "deny") {
      throw new Error(
        `${MFA_REQUIRED_ERROR}: confirme o código do Google Authenticator para continuar.`,
      );
    }
    return next();
  },
);

export const startInstance = createStart(() => ({
  requestMiddleware: [errorMiddleware],
  functionMiddleware: [attachSupabaseAuth, requireMfaMiddleware],
}));
