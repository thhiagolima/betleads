import { createFileRoute } from "@tanstack/react-router";
import { getServiceClient, processWebhookEvent } from "@/lib/webhook-process.server";
import {
  HOUSE_WEBHOOK_MAX_BODY_BYTES,
  payloadTooLargeResponse,
  readBodyLimited,
} from "@/lib/http-body.server";
import { invalidateServerResultCache } from "@/lib/server-result-cache";

async function validSignature(secret: string, payload: string, provided: string | null) {
  if (!provided) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  const expected = Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const received = provided
    .replace(/^sha256=/i, "")
    .trim()
    .toLowerCase();
  if (received.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index++)
    difference |= expected.charCodeAt(index) ^ received.charCodeAt(index);
  return difference === 0;
}

export const Route = createFileRoute("/api/public/webhook/$token/$evento")({
  server: {
    handlers: {
      POST: async ({
        request,
        params,
      }: {
        request: Request;
        params: { token: string; evento: string };
      }) => {
        const { token, evento } = params;
        // Houses send one event per call (a few KB); 256 KB is far above any
        // real payload and keeps abusive bodies out of memory (ENG-05).
        const body = await readBodyLimited(request, HOUSE_WEBHOOK_MAX_BODY_BYTES);
        if (!body.ok) {
          if (body.reason === "too_large") return payloadTooLargeResponse(body.limit);
          return Response.json({ ok: false, error: "corpo ilegível" }, { status: 400 });
        }
        const rawPayload = body.text;
        let payload: Record<string, unknown> = {};
        try {
          payload = rawPayload ? JSON.parse(rawPayload) : {};
        } catch {
          payload = {};
        }

        const sb = getServiceClient();
        if (!sb) {
          return Response.json({ ok: false, error: "Server misconfigured" }, { status: 500 });
        }

        const { data: tenantRow, error: tenantLookupError } = await sb
          .from("tenants")
          .select("id,webhook_secret,webhook_hmac_enforced,is_demo,crm_model,moeda,axio_tenant_id")
          .eq("webhook_token", token)
          .maybeSingle();
        // Do not report an infrastructure/credential failure as an invalid token.
        // Providers won't retry a 404, while a 503 correctly marks the delivery as
        // temporary and makes the deployment configuration problem observable.
        // This also covers the demo-tenant decision (R11): a lookup error never
        // falls through to "not demo" — it is the same 503 as any other
        // read failure on this row, not a silent default.
        if (tenantLookupError) {
          console.error("Webhook tenant lookup failed", {
            code: tenantLookupError.code,
            message: tenantLookupError.message,
          });
          return Response.json(
            { ok: false, error: "webhook service temporarily unavailable" },
            { status: 503 },
          );
        }
        const tenantId = tenantRow?.id as string | undefined;
        if (!tenantRow || !tenantId) {
          return Response.json({ ok: false, error: "token inválido" }, { status: 404 });
        }
        // Demo tenant: reject before any webhook_logs/webhook_event_receipts
        // insert and before HMAC processing side effects. Read from the row
        // already fetched above (no second query) — its error path already
        // answers 503.
        if (tenantRow.is_demo) {
          return Response.json({ ok: false, error: "ambiente de demonstração" }, { status: 403 });
        }
        if (
          tenantRow.webhook_hmac_enforced &&
          tenantRow.webhook_secret &&
          !(await validSignature(
            tenantRow.webhook_secret as string,
            rawPayload,
            request.headers.get("x-webhook-signature"),
          ))
        ) {
          return Response.json({ ok: false, error: "assinatura inválida" }, { status: 401 });
        }

        const response = await processWebhookEvent(sb, tenantId, evento, payload, {
          tenant: {
            crm_model: (tenantRow.crm_model as string | null) ?? null,
            moeda: (tenantRow.moeda as string | null) ?? null,
            axio_tenant_id: (tenantRow.axio_tenant_id as string | null) ?? null,
          },
        });
        if (response.ok) {
          invalidateServerResultCache(`dashboard:${tenantId}:`);
          invalidateServerResultCache(`gamification:${tenantId}:`);
          invalidateServerResultCache(`audience:${tenantId}:`);
        }
        return response;
      },
    },
  },
});
