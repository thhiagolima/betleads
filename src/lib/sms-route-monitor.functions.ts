// Super admin: saldo e teste da rota por conta de SMS (sms-route-monitor.server.ts),
// para o cartão "Rota de SMS" do admin. Para ler o saldo de uma conta na hora,
// use runSmsBalanceCheckNow({ data: { accountId } }) de "@/lib/sms-balance.functions".
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertSuperAdmin } from "@/lib/provider-governance.server";

import { loadSmsAccountMonitor, type SmsAccountMonitor } from "./sms-route-monitor.server";

type AuthContext = { userId: string };

export const smsAccountMonitorInput = z.object({
  accountIds: z.array(z.string().uuid()).min(1).max(20),
});

/**
 * Para cada conta de SMS pedida: a última leitura de saldo e o último SMS de
 * controle (ver SmsAccountMonitor). Só super admin.
 */
export const getSmsAccountMonitors = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => smsAccountMonitorInput.parse(data))
  .handler(async ({ data, context }): Promise<SmsAccountMonitor[]> => {
    await assertSuperAdmin((context as AuthContext).userId);
    return Promise.all([...new Set(data.accountIds)].map((id) => loadSmsAccountMonitor(id)));
  });
