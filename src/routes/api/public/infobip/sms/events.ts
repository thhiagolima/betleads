// Delivery reports of SMS sent through Infobip accounts (Fase 4 of the
// per-house providers). The notifyUrl carries ?token= — the global token for
// platform accounts, the account's own token for a house-owned account
// (provider-callback-tokens.server.ts); logic in
// src/lib/infobip-sms-callback.server.ts. Reports that match no house send
// may be the platform's route probe (SMS de controle sent through the
// Infobip route, sms-route-probe.server.ts): those go to the probe matcher.
import { createFileRoute } from "@tanstack/react-router";
import { applyInfobipSmsReports } from "@/lib/infobip-sms-callback.server";
import { infobipSmsCallbackToken } from "@/lib/infobip-sms.server";
import {
  ownedAccountIdsFor,
  resolveCallbackScope,
  touchCallbackReceived,
} from "@/lib/provider-callback-tokens.server";
import {
  applyInfobipProbeReports,
  unmatchedMessageIdsOf,
  unmatchedReportCount,
} from "@/lib/sms-route-probe.server";

export const Route = createFileRoute("/api/public/infobip/sms/events")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const scope = await resolveCallbackScope(
          new URL(request.url).searchParams.get("token"),
          infobipSmsCallbackToken() ?? undefined,
        );
        if (!scope) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (scope.kind === "account") await touchCallbackReceived(scope.accountId);
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json({ error: "invalid json" }, { status: 400 });
        }
        const result = await applyInfobipSmsReports(body, {
          scope,
          ownedAccountIds: await ownedAccountIdsFor(scope),
        });
        // Probes go out through the platform route: never an account token's report.
        let probes = 0;
        if (scope.kind !== "account" && unmatchedReportCount(result) > 0) {
          try {
            probes = await applyInfobipProbeReports(body, unmatchedMessageIdsOf(result) ?? undefined);
          } catch (error) {
            console.error("[infobip-sms-events] probe report failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return Response.json({ ok: true, ...result, probes });
      },
    },
  },
});
