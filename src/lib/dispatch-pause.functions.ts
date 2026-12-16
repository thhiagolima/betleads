import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import { tenantReads } from "@/lib/active-tenant-filter";

const ChannelSchema = z.enum(["sms", "email", "call"]);
export type DispatchChannel = z.infer<typeof ChannelSchema>;

export type PauseRow = {
  channel: DispatchChannel;
  paused: boolean;
  paused_at: string | null;
  reason: string | null;
  /** Pausa da plataforma (ordem da BetLeads): a casa não retoma. */
  locked_by_platform: boolean;
  /** Quem está vendo pode retomar: pausa sem trava, ou super admin. */
  can_resume: boolean;
};

export const getDispatchPauseState = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<Record<DispatchChannel, PauseRow>> => {
    const reads = await tenantReads(context.supabase);
    const { data, error } = await reads
      .from("dispatch_pause_state")
      .select("channel,paused,paused_at,reason,locked_by_platform");
    if (error) throw error;
    const empty = (channel: DispatchChannel): PauseRow => ({
      channel,
      paused: false,
      paused_at: null,
      reason: null,
      locked_by_platform: false,
      can_resume: true,
    });
    const base: Record<DispatchChannel, PauseRow> = {
      sms: empty("sms"),
      email: empty("email"),
      call: empty("call"),
    };
    const rows = (data ?? []) as Array<Omit<PauseRow, "can_resume">>;
    // Super admin is only looked up when a locked pause is on screen.
    let superAdmin: boolean | null = null;
    for (const r of rows) {
      const ch = r.channel as DispatchChannel;
      if (!base[ch]) continue;
      const locked = Boolean(r.paused && r.locked_by_platform);
      if (locked && superAdmin === null) {
        const { isSuperAdminUser } = await import("@/lib/billing/billing-state.server");
        superAdmin = await isSuperAdminUser(context.userId);
      }
      base[ch] = { ...r, locked_by_platform: locked, can_resume: !locked || superAdmin === true };
    }
    return base;
  });

const SetPauseInput = z.object({
  channel: ChannelSchema,
  paused: z.boolean(),
  reason: z.string().max(500).optional(),
});

export const setDispatchPause = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => SetPauseInput.parse(input))
  .handler(async ({ data, context }) => {
    const { supabase } = context;
    const { error } = await supabase.from("dispatch_pause_state").upsert(
      {
        channel: data.channel,
        paused: data.paused,
        paused_at: data.paused ? new Date().toISOString() : null,
        reason: data.reason ?? null,
      },
      { onConflict: "channel,tenant_id" },
    );
    if (error) throw error;
    return { ok: true };
  });
