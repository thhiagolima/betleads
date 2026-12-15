// Rota de SMS da plataforma (Admin › Canais › Rota de SMS): qual conta envia
// os SMS das casas que seguem a padrão (platform_channel_defaults 'sms') e a
// troca dela pelo super admin. Corpos das server functions de
// sms-route.functions.ts, exportados para os testes das travas.
//
// Trocar a rota NÃO mexe na pausa de SMS (dispatch_pause_state /
// automation_settings.sms_paused): quem retoma é o dono, pessoalmente.

import type { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { auditAdminAction } from "@/lib/admin-audit.server";
import { assertSuperAdmin } from "@/lib/provider-governance.server";
import {
  DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
  infobipConfigured,
  invalidateProviderAccountsCache,
  loadProviderAccountForAdmin,
  platformDefaultAccountId,
  shortBrasilConfigured,
} from "@/lib/provider-accounts.server";
import { latestBalanceCheckFor } from "@/lib/sms-balance.server";
import { resetPlatformSmsBreaker } from "@/lib/sms-provider-breaker.server";
import { DEFAULT_ENABLED_CHANNELS } from "@/lib/tenant-channels.shared";
import {
  SMS_ROUTE_PROVIDER_LABEL,
  type SmsRouteAccountView,
  type SmsRouteHouse,
  type SmsRouteOverview,
  type SmsRouteProviderName,
  type SwitchSmsRouteResult,
  type switchSmsRouteInput,
} from "@/lib/sms-route.shared";

type AdminContext = { userId: string };

const db = () => supabaseAdmin as any; // eslint-disable-line @typescript-eslint/no-explicit-any

type AccountRow = {
  id: string;
  provider: string;
  label: string;
  channels: string[] | null;
  status: string;
  owner_tenant_id: string | null;
};

const SMS_PROVIDERS = new Set<string>(["short_brasil", "infobip"]);

export const SMS_ROUTE_MESSAGES = {
  notFound: "Conta de provedor não encontrada.",
  owned: "Esta é a conta própria de uma casa: não pode ser a rota de SMS da plataforma.",
  inactive: "Esta conta está desativada. Reative-a em Integrações antes de usar.",
  noSms: "Esta conta não envia SMS. Ligue o canal SMS nela em Integrações antes de usar.",
  notConfigured:
    "Esta conta ainda não tem as credenciais de envio. Cadastre-as em Integrações antes de usar.",
} as const;

/** Tabela/coluna ainda não criada (app novo antes da migração). */
function isMissingRelationError(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    /does not exist|could not find the table/i.test(error.message ?? "")
  );
}

/** Credenciais presentes (env ou banco decifrado). Falha ao ler = não configurada. */
async function accountConfigured(accountId: string): Promise<boolean> {
  try {
    const account = await loadProviderAccountForAdmin(accountId);
    if (account.provider === "short_brasil") return shortBrasilConfigured(account);
    if (account.provider === "infobip") return infobipConfigured(account);
    return false;
  } catch {
    return false;
  }
}

/** Por que a conta não pode virar a rota de SMS (null = pode). */
async function blockedReason(row: AccountRow): Promise<string | null> {
  if (row.owner_tenant_id) return SMS_ROUTE_MESSAGES.owned;
  if (row.status !== "active") return SMS_ROUTE_MESSAGES.inactive;
  if (!SMS_PROVIDERS.has(row.provider) || !(row.channels ?? []).includes("sms")) {
    return SMS_ROUTE_MESSAGES.noSms;
  }
  if (!(await accountConfigured(row.id))) return SMS_ROUTE_MESSAGES.notConfigured;
  return null;
}

async function currentSmsDefault(): Promise<{
  accountId: string;
  updatedAt: string | null;
  updatedBy: string | null;
}> {
  const { data, error } = await db()
    .from("platform_channel_defaults")
    .select("provider_account_id, updated_at, updated_by")
    .eq("channel", "sms")
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as {
    provider_account_id: string;
    updated_at: string | null;
    updated_by: string | null;
  } | null;
  return {
    accountId: row?.provider_account_id ?? DEFAULT_SHORT_BRASIL_ACCOUNT_ID,
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by ?? null,
  };
}

/** Fecha o disjuntor da rota da plataforma: a conta nova não herda o estado
 * aberto da antiga. Falha só loga (a troca já foi gravada). */
async function resetPlatformBreaker(): Promise<void> {
  try {
    await resetPlatformSmsBreaker();
  } catch (error) {
    console.error("[sms-route] falha ao fechar o disjuntor da rota de SMS", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const sms = (n: number) => `${Math.trunc(n).toLocaleString("pt-BR")} SMS`;

/** Última leitura de saldo guardada da conta (sem ir ao provedor). */
async function accountBalance(accountId: string): Promise<SmsRouteAccountView["balance"]> {
  try {
    const row = await latestBalanceCheckFor(accountId, DEFAULT_SHORT_BRASIL_ACCOUNT_ID);
    if (!row) return null;
    if (row.result !== "ok") return { text: "não foi possível ler", at: row.checked_at };
    const smsCount = row.shortcode_sms == null ? null : Number(row.shortcode_sms);
    const amount = row.balance_amount == null ? null : Number(row.balance_amount);
    const money =
      amount != null && Number.isFinite(amount)
        ? amount.toLocaleString("pt-BR", {
            style: "currency",
            currency: row.currency || "BRL",
          })
        : null;
    if (smsCount != null && Number.isFinite(smsCount)) {
      return {
        text: money ? `${money} (cerca de ${sms(smsCount)})` : sms(smsCount),
        at: row.checked_at,
      };
    }
    return money ? { text: money, at: row.checked_at } : null;
  } catch (error) {
    console.warn("[sms-route] saldo da conta ilegível", {
      accountId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Último SMS de controle que saiu pela conta. */
async function accountProbe(accountId: string): Promise<SmsRouteAccountView["probe"]> {
  try {
    const latest = async (legacy: boolean) => {
      let q = db().from("sms_route_probes").select("sent_at, result, delivery_status");
      q = legacy ? q.is("provider_account_id", null) : q.eq("provider_account_id", accountId);
      const { data, error } = await q.order("sent_at", { ascending: false }).limit(1);
      if (error) throw new Error(error.message);
      return (
        (data ?? []) as Array<{
          sent_at: string;
          result: string;
          delivery_status: string | null;
        }>
      )[0];
    };
    let row = await latest(false);
    if (!row && accountId === DEFAULT_SHORT_BRASIL_ACCOUNT_ID) row = await latest(true);
    if (!row) return null;
    const text =
      row.result === "no_balance"
        ? "recusado: sem saldo"
        : row.result === "auth_error"
          ? "recusado: credencial"
          : row.result !== "accepted"
            ? "erro no envio"
            : row.delivery_status === "delivered"
              ? "entregue"
              : row.delivery_status === "failed"
                ? "não entregue"
                : "enviado, aguardando entrega";
    return { text, at: row.sent_at };
  } catch (error) {
    console.warn("[sms-route] teste da rota ilegível", {
      accountId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Troca

export async function adminSwitchSmsRouteFor(
  context: AdminContext,
  data: z.infer<typeof switchSmsRouteInput>,
): Promise<SwitchSmsRouteResult> {
  await assertSuperAdmin(context.userId);

  const { data: found, error } = await db()
    .from("provider_accounts")
    .select("id, provider, label, channels, status, owner_tenant_id")
    .eq("id", data.accountId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = found as AccountRow | null;
  if (!row) throw new Error(SMS_ROUTE_MESSAGES.notFound);
  const reason = await blockedReason(row);
  if (reason) throw new Error(reason);

  const provider = row.provider as SmsRouteProviderName;
  const before = await currentSmsDefault();
  const result: SwitchSmsRouteResult = {
    changed: before.accountId !== row.id,
    accountId: row.id,
    label: row.label,
    providerLabel: SMS_ROUTE_PROVIDER_LABEL[provider],
    previousAccountId: before.accountId,
  };
  if (!result.changed) return result;

  const { error: upsertError } = await db().from("platform_channel_defaults").upsert(
    {
      channel: "sms",
      provider_account_id: row.id,
      updated_by: context.userId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "channel" },
  );
  if (upsertError) throw new Error(upsertError.message);

  // Esta instância passa a enviar pela conta nova já; as outras em até
  // PROVIDER_ACCOUNTS_CACHE_MS (30 s). Reler a padrão atualiza também o id
  // síncrono que escolhe a chave do disjuntor da plataforma.
  invalidateProviderAccountsCache();
  try {
    await platformDefaultAccountId("sms");
  } catch (refreshError) {
    console.warn("[sms-route] releitura da padrão de SMS falhou", {
      error: refreshError instanceof Error ? refreshError.message : String(refreshError),
    });
  }
  await resetPlatformBreaker();

  await auditAdminAction({
    actorUserId: context.userId,
    action: "sms_route.switch",
    before: { channel: "sms", provider_account_id: before.accountId },
    after: { channel: "sms", provider_account_id: row.id, provider: row.provider },
  });
  return result;
}

// ---------------------------------------------------------------------------
// Leitura do card

async function actorName(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  try {
    const authAdmin = (
      supabaseAdmin as unknown as {
        auth?: {
          admin?: {
            getUserById?: (id: string) => Promise<{
              data: {
                user: { email?: string | null; user_metadata?: Record<string, unknown> } | null;
              } | null;
              error: unknown;
            }>;
          };
        };
      }
    ).auth?.admin;
    if (!authAdmin?.getUserById) return null;
    const { data, error } = await authAdmin.getUserById(userId);
    if (error || !data?.user) return null;
    const meta = data.user.user_metadata ?? {};
    const name = [meta.nome, meta.full_name, meta.name].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    return name?.trim() ?? data.user.email ?? null;
  } catch {
    return null;
  }
}

async function lastSmsChange(): Promise<{
  changedAt: string;
  changedBy: string | null;
  accountId: string | null;
} | null> {
  const { data, error } = await db()
    .from("platform_channel_default_history")
    .select("changed_at, changed_by, new_provider_account_id")
    .eq("channel", "sms")
    .order("changed_at", { ascending: false })
    .limit(1);
  if (error) {
    if (isMissingRelationError(error)) return null;
    throw new Error(error.message);
  }
  const row = (
    (data ?? []) as Array<{
      changed_at: string;
      changed_by: string | null;
      new_provider_account_id: string | null;
    }>
  )[0];
  return row
    ? {
        changedAt: row.changed_at,
        changedBy: row.changed_by,
        accountId: row.new_provider_account_id,
      }
    : null;
}

async function smsProviderCost(): Promise<number | null> {
  const { data, error } = await db()
    .from("billing_price_book")
    .select("provider_unit_cost, valid_from")
    .eq("item", "sms")
    .lte("valid_from", new Date().toISOString())
    .order("valid_from", { ascending: false })
    .limit(1);
  if (error) return null;
  const raw = ((data ?? []) as Array<{ provider_unit_cost: number | string | null }>)[0]
    ?.provider_unit_cost;
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

async function smsQueue(followerIds: string[]): Promise<SmsRouteOverview["queue"]> {
  if (!followerIds.length) return { campaignSms: 0, journeyDue: 0 };
  try {
    const followers = new Set(followerIds);
    const [campaigns, journeys] = await Promise.all([
      db()
        .from("sms_campaigns")
        .select("tenant_id, provider_account_id, total_count, sent_count, failed_count")
        .in("status", ["agendada", "enviando"])
        .is("provider_account_id", null),
      db()
        .from("journey_enrollments")
        .select("id", { count: "exact", head: true })
        .in("tenant_id", followerIds)
        .in("status", ["active", "waiting"])
        .lte("next_run_at", new Date().toISOString()),
    ]);
    if (campaigns.error) throw new Error(campaigns.error.message);
    if (journeys.error) throw new Error(journeys.error.message);
    let campaignSms = 0;
    for (const c of (campaigns.data ?? []) as Array<{
      tenant_id: string;
      total_count: number | null;
      sent_count: number | null;
      failed_count: number | null;
    }>) {
      if (!followers.has(c.tenant_id)) continue;
      campaignSms += Math.max(
        0,
        (c.total_count ?? 0) - (c.sent_count ?? 0) - (c.failed_count ?? 0),
      );
    }
    return { campaignSms, journeyDue: journeys.count ?? 0 };
  } catch (error) {
    console.warn("[sms-route] fila de SMS ilegível", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function adminSmsRouteOverviewFor(context: AdminContext): Promise<SmsRouteOverview> {
  await assertSuperAdmin(context.userId);

  const [
    accountsRes,
    tenantsRes,
    channelsRes,
    overridesRes,
    pausesRes,
    settingsRes,
    current,
    lastChange,
    cost,
  ] = await Promise.all([
    db()
      .from("provider_accounts")
      .select("id, provider, label, channels, status, owner_tenant_id, created_at")
      .order("created_at", { ascending: true }),
    db().from("tenants").select("id, nome, is_demo").order("nome"),
    db().from("tenant_channels").select("tenant_id, channel, enabled").eq("channel", "sms"),
    db()
      .from("tenant_channel_providers")
      .select("tenant_id, channel, provider_account_id")
      .eq("channel", "sms"),
    db()
      .from("dispatch_pause_state")
      .select("tenant_id, channel, paused")
      .eq("channel", "sms")
      .eq("paused", true),
    db().from("automation_settings").select("tenant_id, paused, sms_paused"),
    currentSmsDefault(),
    lastSmsChange(),
    smsProviderCost(),
  ]);
  for (const res of [accountsRes, tenantsRes, channelsRes, overridesRes]) {
    if (res.error) throw new Error(res.error.message);
  }

  const accounts = (accountsRes.data ?? []) as AccountRow[];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const tenants = (
    (tenantsRes.data ?? []) as Array<{ id: string; nome: string; is_demo?: boolean | null }>
  ).filter((t) => t.is_demo !== true);
  const smsEnabled = new Map<string, boolean>();
  for (const r of (channelsRes.data ?? []) as Array<{ tenant_id: string; enabled: boolean }>) {
    smsEnabled.set(r.tenant_id, r.enabled);
  }
  const override = new Map<string, string>();
  for (const r of (overridesRes.data ?? []) as Array<{
    tenant_id: string;
    provider_account_id: string;
  }>) {
    override.set(r.tenant_id, r.provider_account_id);
  }

  const followers: SmsRouteHouse[] = [];
  const otherAccount: SmsRouteHouse[] = [];
  const ownAccount: SmsRouteHouse[] = [];
  for (const t of tenants) {
    const accountId = override.get(t.id);
    if (accountId) {
      const account = byId.get(accountId);
      const house = { id: t.id, nome: t.nome, accountLabel: account?.label ?? "Conta removida" };
      if (account?.owner_tenant_id) ownAccount.push(house);
      else otherAccount.push(house);
      continue;
    }
    if (smsEnabled.get(t.id) ?? DEFAULT_ENABLED_CHANNELS.sms)
      followers.push({ id: t.id, nome: t.nome });
  }

  const followerIds = new Set(followers.map((h) => h.id));
  const paused = new Set<string>();
  if (!pausesRes.error) {
    for (const r of (pausesRes.data ?? []) as Array<{ tenant_id: string }>) {
      if (followerIds.has(r.tenant_id)) paused.add(r.tenant_id);
    }
  }
  if (!settingsRes.error) {
    for (const r of (settingsRes.data ?? []) as Array<{
      tenant_id: string;
      paused: boolean | null;
      sms_paused: boolean | null;
    }>) {
      if (followerIds.has(r.tenant_id) && (r.paused || r.sms_paused)) paused.add(r.tenant_id);
    }
  }

  const candidates = accounts.filter(
    (a) =>
      !a.owner_tenant_id &&
      SMS_PROVIDERS.has(a.provider) &&
      (a.channels ?? []).includes("sms") &&
      (a.status === "active" || a.id === current.accountId),
  );
  const views: SmsRouteAccountView[] = await Promise.all(
    candidates.map(async (a) => {
      const provider = a.provider as SmsRouteProviderName;
      return {
        id: a.id,
        provider,
        providerLabel: SMS_ROUTE_PROVIDER_LABEL[provider],
        label: a.label,
        active: a.status === "active",
        configured: await accountConfigured(a.id),
        current: a.id === current.accountId,
        // Custo do provedor por SMS: o mesmo nas duas rotas (decisão do dono: R$ 0,059).
        costPerSms: cost,
        blockedReason: a.id === current.accountId ? null : await blockedReason(a),
        balance: await accountBalance(a.id),
        probe: await accountProbe(a.id),
      };
    }),
  );
  views.sort((a, b) => Number(b.current) - Number(a.current));

  const currentRow = byId.get(current.accountId);
  const currentProvider = (currentRow?.provider ?? "short_brasil") as SmsRouteProviderName;
  // A última troca só vale se levou à conta de hoje (senão, a data da linha).
  const change = lastChange?.accountId === current.accountId ? lastChange : null;
  const changedBy = change ? change.changedBy : current.updatedBy;

  return {
    current: {
      accountId: current.accountId,
      label: currentRow?.label ?? "Short Brasil (padrão)",
      providerLabel: SMS_ROUTE_PROVIDER_LABEL[currentProvider] ?? "Short Brasil",
      since: change?.changedAt ?? current.updatedAt,
      changedBy: await actorName(changedBy),
    },
    accounts: views,
    followers,
    otherAccount,
    ownAccount,
    queue: await smsQueue([...followerIds]),
    pause: {
      pausedHouses: paused.size,
      allPaused: followers.length > 0 && paused.size === followers.length,
    },
    generatedAt: new Date().toISOString(),
  };
}
