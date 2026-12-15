// Provider label ("short-brasil" / "infobip") of the SMS route, for job runs
// (dispatch_runs.provider / job runs) and journey executions. The platform SMS
// default may be Short Brasil or Infobip (super admin, platform_channel_defaults
// 'sms'), so these labels are never hardcoded.
//
// Cheap: the env accounts are known statically; any other account's provider
// is read once (provider_accounts.provider never changes for an id) and kept
// for the life of the process. Never throws: an unknown provider falls back to
// "short-brasil" (the historical label).

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  DEFAULT_INFOBIP_ACCOUNT_ID,
  DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
  platformSmsDefaultIdSync,
} from "./provider-accounts.server";

export type SmsProviderLabel = "short-brasil" | "infobip";

const known = new Map<string, SmsProviderLabel>();

/** Test hook. */
export function __resetSmsProviderLabelsForTests() {
  known.clear();
}

/** provider_accounts.provider ("short_brasil" / "infobip") -> log label. */
export function smsProviderLabelOf(provider: string | null | undefined): SmsProviderLabel | null {
  if (provider === "infobip") return "infobip";
  if (provider === "short_brasil" || provider === "short-brasil") return "short-brasil";
  return null;
}

/** Label of one SMS account (null when it cannot be told). Never throws. */
export async function smsProviderOfAccount(
  accountId: string | null | undefined,
): Promise<SmsProviderLabel | null> {
  if (!accountId) return null;
  if (accountId === DEFAULT_SHORT_BRASIL_ACCOUNT_ID) return "short-brasil";
  if (accountId === DEFAULT_INFOBIP_ACCOUNT_ID) return "infobip";
  const cached = known.get(accountId);
  if (cached) return cached;
  try {
    const { data, error } = await (supabaseAdmin as any) // eslint-disable-line @typescript-eslint/no-explicit-any
      .from("provider_accounts")
      .select("provider")
      .eq("id", accountId)
      .maybeSingle();
    if (error) return null;
    const label = smsProviderLabelOf((data as { provider?: string } | null)?.provider);
    if (label) known.set(accountId, label);
    return label;
  } catch {
    return null;
  }
}

/** Label of the platform SMS default right now (runs that span many houses). */
export async function platformSmsProviderLabel(): Promise<SmsProviderLabel> {
  let id: string | null = null;
  try {
    id = platformSmsDefaultIdSync();
  } catch {
    id = null;
  }
  return (await smsProviderOfAccount(id)) ?? "short-brasil";
}

/**
 * Label of a run: the only provider that actually sent in it, else the
 * platform default's.
 */
export async function runSmsProviderLabel(
  sentVia: Iterable<SmsProviderLabel | null | undefined>,
): Promise<SmsProviderLabel> {
  const seen = new Set<SmsProviderLabel>();
  for (const provider of sentVia) if (provider) seen.add(provider);
  if (seen.size === 1) return [...seen][0];
  return platformSmsProviderLabel();
}
