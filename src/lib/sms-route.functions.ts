// Server functions de Admin › Canais › Rota de SMS (só super admin; a trava
// é repetida no servidor). Corpos em sms-route-admin.server.ts.
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { switchSmsRouteInput } from "./sms-route.shared";

export const adminSmsRouteOverview = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { adminSmsRouteOverviewFor } = await import("./sms-route-admin.server");
    return adminSmsRouteOverviewFor(context);
  });

export const adminSwitchSmsRoute = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => switchSmsRouteInput.parse(data))
  .handler(async ({ data, context }) => {
    const { adminSwitchSmsRouteFor } = await import("./sms-route-admin.server");
    return adminSwitchSmsRouteFor(context, data);
  });
