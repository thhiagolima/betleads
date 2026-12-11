import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { getPlayerJourneysFor } from "./journeys/read.server";
import { resolveOperationalTenantId } from "./tenant-access.server";

/**
 * Journeys of one player (P3): current journeys with step, next send and why
 * they are paused, recent exits in plain language, and messages received in
 * the last 7 days against the per-player limit. The core
 * (journeys/read.server.ts) reads with the admin client filtered by the
 * operational house, which resolveOperationalTenantId already checked.
 */
export const getPlayerJourneys = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((value: unknown) => z.object({ playerId: z.string().uuid() }).parse(value))
  .handler(async ({ data, context }) => {
    const tenantId = await resolveOperationalTenantId(context.supabase);
    return getPlayerJourneysFor(tenantId, data.playerId);
  });
