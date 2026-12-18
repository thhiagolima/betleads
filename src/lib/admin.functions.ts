// Server functions de Super Admin: gerenciamento de usuários, preços e impersonação.
import { createServerFn } from "@tanstack/react-start";
import { auditAdminAction } from "@/lib/admin-audit.server";
import { dbUuid } from "@/lib/zod-helpers";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { EXPERT_MEMBER_GUARD } from "@/lib/house-member-roles";
import { z } from "zod";

async function assertSuperAdmin(userId: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin.rpc("is_super_admin", { _user_id: userId });
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Apenas o super admin pode realizar esta ação");
}

export const adminGetSmsProviderConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertSuperAdmin(context.userId);
    const { envInfobipAccount, envShortBrasilAccount, infobipConfigured, shortBrasilConfigured } =
      await import("@/lib/provider-accounts.server");
    // Contas padrão da plataforma. Contas por casa: tenant_channel_providers.
    const sms = envShortBrasilAccount();
    const infobip = envInfobipAccount();
    const appUrl = (process.env.PUBLIC_APP_URL ?? "https://betleads.io").replace(/\/$/, "");
    const smsProvider = sms.shortcodeToken ? "Short Code" : "Short Brasil (legado)";
    const smsEndpoint = sms.shortcodeToken ? sms.shortcodeUrl : sms.singleUrl;
    // Sem ?token=: com ele a Short Brasil devolvia só o token no callback.
    const smsCallbackUrl = `${appUrl}/api/public/sms-webhook`;
    const channels = [
      {
        channel: "SMS",
        provider: smsProvider,
        configured: shortBrasilConfigured(sms),
        endpoint: smsEndpoint,
        callbackUrl: smsCallbackUrl,
      },
      {
        channel: "E-mail",
        provider: "Infobip",
        configured: infobipConfigured(infobip),
        endpoint: `${infobip.baseUrl}/email/3/send`,
        callbackUrl: `${appUrl}/api/public/infobip/email/events`,
      },
      {
        channel: "Voz",
        provider: "Infobip",
        configured: infobipConfigured(infobip),
        endpoint: `${infobip.baseUrl}/calls/1/calls`,
        callbackUrl: `${appUrl}/api/public/infobip/voice/events`,
      },
    ];
    return {
      channels,
      configured: shortBrasilConfigured(sms),
      provider: smsProvider,
      endpoint: smsEndpoint,
      callbackUrl: smsCallbackUrl,
      credentials: {
        token: Boolean(sms.shortcodeToken),
        usuario: Boolean(sms.usuario),
        chave: Boolean(sms.chave),
        webhookSecret: Boolean(process.env.SHORT_BRASIL_WEBHOOK_SECRET),
      },
    };
  });

// ─── Listagem com uso ────────────────────────────────────────────────────────
const listInput = z
  .object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
  })
  .default({});

export const adminListUsers = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => listInput.parse(data ?? {}))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const args: Record<string, string> = {};
    if (data.from) args._from = data.from;
    if (data.to) args._to = data.to;

    // The account directory is the source of truth for this screen.  Do not make
    // the presence of users depend on the usage aggregation RPC: an error (or a
    // stale version) of that RPC used to make the UI show "0 usuários".
    const [authResult, membershipsResult, tenantsResult, usageResult] = await Promise.all([
      supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 }),
      supabaseAdmin.from("user_roles").select("user_id,tenant_id,role"),
      supabaseAdmin.from("tenants").select("id,nome"),
      // This RPC checks auth.uid(); it must run with the requesting super
      // admin's JWT, not with the elevated client (which has no auth.uid()).
      context.supabase.rpc("admin_list_users_with_usage", args),
    ]);
    if (authResult.error) throw new Error(authResult.error.message);
    if (membershipsResult.error) throw new Error(membershipsResult.error.message);
    if (tenantsResult.error) throw new Error(tenantsResult.error.message);

    const memberships = membershipsResult.data ?? [];
    const tenantNameById = new Map(
      (tenantsResult.data ?? []).map((tenant) => [tenant.id, tenant.nome]),
    );
    const superAdminIds = new Set(
      memberships
        .filter((membership) => membership.role === "super_admin")
        .map((membership) => membership.user_id),
    );
    const membershipsByUser = new Map<string, typeof memberships>();
    for (const membership of memberships) {
      const userMemberships = membershipsByUser.get(membership.user_id) ?? [];
      userMemberships.push(membership);
      membershipsByUser.set(membership.user_id, userMemberships);
    }
    const usageByUser = new Map((usageResult.data ?? []).map((row) => [row.user_id, row]));

    const users = authResult.data.users
      .filter((user) => !superAdminIds.has(user.id))
      .map((user) => {
        const userMemberships = membershipsByUser.get(user.id) ?? [];
        const usage = usageByUser.get(user.id);
        const tenantIds = userMemberships
          .map((membership) => membership.tenant_id)
          .filter((tenantId): tenantId is string => Boolean(tenantId));
        const tenantNames = [
          ...new Set(tenantIds.map((tenantId) => tenantNameById.get(tenantId)).filter(Boolean)),
        ];
        const roles = [
          ...new Set(userMemberships.map((membership) => membership.role).filter(Boolean)),
        ];

        return {
          user_id: user.id,
          email: user.email ?? null,
          created_at: user.created_at ?? null,
          last_sign_in_at: user.last_sign_in_at ?? null,
          banned_until: user.banned_until ?? null,
          mfa_enabled: (user.factors ?? []).some((factor) => factor.status === "verified"),
          tenant_id: usage?.tenant_id ?? tenantIds[0] ?? null,
          tenant_nome: usage?.tenant_nome ?? (tenantNames.join(", ") || null),
          role: usage?.role ?? (roles.join(", ") || null),
          sms_count: usage?.sms_count ?? 0,
          sms_cost: usage?.sms_cost ?? 0,
          call_minutes: usage?.call_minutes ?? 0,
          call_cost: usage?.call_cost ?? 0,
          email_count: usage?.email_count ?? 0,
          email_cost: usage?.email_cost ?? 0,
          total_cost: usage?.total_cost ?? 0,
        };
      })
      .sort((a, b) => (a.email ?? "").localeCompare(b.email ?? "", "pt-BR"));

    return { users, usageUnavailable: Boolean(usageResult.error) };
  });

export const adminPlatformMetrics = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => listInput.parse(data ?? {}))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const args: Record<string, string> = {};
    if (data.from) args._from = data.from;
    if (data.to) args._to = data.to;
    const { data: metrics, error } = await context.supabase.rpc("admin_platform_metrics", args);
    if (error) throw new Error(error.message);
    return { metrics: metrics ?? {} };
  });

// ─── Preços ─────────────────────────────────────────────────────────────────
// Global default prices live in `billing_price_book` (PG1 Task 2): the
// current (latest `valid_from`) row per item. Per-tenant overrides are a
// separate, item-scoped dialog — see `src/lib/billing/billing.functions.ts`
// (`adminSetTenantPrice`/`adminClearTenantPrice`).
const BILLING_ITEMS = ["sms", "voice_30s", "email", "webpush", "webpush_lead"] as const;

/** Body of `getPricing`, exported so the "latest valid_from <= now()" rule is directly testable. */
export async function getPricingFor(userId: string) {
  await assertSuperAdmin(userId);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // Only prices already in effect: a future-dated `valid_from` is not the
  // current price, even if it's the most recently inserted row.
  const { data, error } = await supabaseAdmin
    .from("billing_price_book")
    .select(
      "item, unit_price, provider_unit_cost, free_monthly_units, charge_unanswered_blocks, created_at, valid_from",
    )
    .lte("valid_from", new Date().toISOString())
    .order("valid_from", { ascending: false });
  if (error) throw new Error(error.message);
  // Most recent (still-current) row per item (the table keeps full history by valid_from).
  const latestByItem = new Map<string, (typeof data)[number]>();
  for (const row of data ?? []) {
    if (!latestByItem.has(row.item)) latestByItem.set(row.item, row);
  }
  const pricing = BILLING_ITEMS.map(
    (item) =>
      latestByItem.get(item) ?? {
        item,
        unit_price: 0,
        provider_unit_cost: null,
        free_monthly_units: 0,
        charge_unanswered_blocks: 0,
        created_at: null,
      },
  );
  return { pricing };
}

export const getPricing = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => getPricingFor(context.userId));

const pricingInput = z.object({
  item: z.enum(BILLING_ITEMS),
  unit_price: z.number().min(0).max(1000),
  provider_unit_cost: z.number().min(0).max(1000).optional().nullable(),
  free_monthly_units: z.number().int().min(0).max(10_000_000).optional(),
  // Blocos de 30 s cobrados numa chamada não atendida (PG3). Só vale para
  // voice_30s; para os outros itens não é enviado e o SQL mantém o valor.
  charge_unanswered_blocks: z.number().int().min(0).max(100).optional(),
});

type PricingServerContext = {
  userId: string;
  // Loose on purpose: the real runtime value is the per-request, user-scoped
  // Supabase client the auth middleware attaches (never `supabaseAdmin`).
  supabase: unknown;
};

type LooseRpcClient = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ error: { message: string } | null }>;
};

/**
 * Body of `setPricing`, exported so the "must run as the caller, not
 * supabaseAdmin" fix is directly unit-testable. `admin_set_price` checks
 * `is_super_admin()` with no service_role bypass, so it must run through
 * `ctx.supabase` (the caller's own client) — through `supabaseAdmin`,
 * `auth.uid()` is null, `is_super_admin()` is false, and the call fails with
 * `forbidden` even for a real super admin.
 */
export async function setPricingFor(ctx: PricingServerContext, data: z.infer<typeof pricingInput>) {
  await assertSuperAdmin(ctx.userId);
  const args: Record<string, unknown> = {
    _item: data.item,
    _unit_price: data.unit_price,
    _provider_unit_cost: data.provider_unit_cost ?? undefined,
    _free_monthly_units: data.free_monthly_units ?? 0,
  };
  if (data.item === "voice_30s" && data.charge_unanswered_blocks !== undefined) {
    args._charge_unanswered_blocks = data.charge_unanswered_blocks;
  }
  const { error } = await (ctx.supabase as LooseRpcClient).rpc("admin_set_price", args);
  if (error) throw new Error(error.message);
  return { ok: true };
}

export const setPricing = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => pricingInput.parse(data))
  .handler(async ({ data, context }) => setPricingFor(context as PricingServerContext, data));

// ─── Criar novo usuário (com tenant próprio) ────────────────────────────────
const createUserInput = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(200),
});

export const adminCreateUser = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => createUserInput.parse(data))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // 1. Cria o usuário em auth.users (email já confirmado)
    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      email: data.email,
      password: data.password,
      email_confirm: true,
      app_metadata: { force_password_change: true },
    });
    if (createErr) throw new Error(createErr.message);
    const newUser = created.user;
    if (!newUser) throw new Error("Falha ao criar usuário");

    // 2. Cria um tenant para esse usuário

    // 3. Liga o usuário ao tenant com role 'user'
    await auditAdminAction({
      actorUserId: context.userId,
      action: "user.created",
      targetUserId: newUser.id,
      after: { email: newUser.email },
    });
    return { ok: true, user_id: newUser.id };
  });

// ─── Ativar / desativar usuário ─────────────────────────────────────────────
const setActiveInput = z.object({
  user_id: dbUuid(),
  active: z.boolean(),
});

export const adminSetUserActive = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => setActiveInput.parse(data))
  .handler(async ({ data, context }) => adminSetUserActiveFor(context, data));

export async function adminSetUserActiveFor(
  ctx: { userId: string },
  data: z.infer<typeof setActiveInput>,
) {
  await assertSuperAdmin(ctx.userId);
  if (data.user_id === ctx.userId) {
    throw new Error("Você não pode desativar sua própria conta");
  }
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { error } = await supabaseAdmin.auth.admin.updateUserById(data.user_id, {
    ban_duration: data.active ? "none" : "876000h", // 100 anos
  });
  if (error) throw new Error(error.message);
  if (!data.active) {
    // A banned user keeps no MCP access: tokens already issued stop resolving.
    const { removeMcpAccessForUser } = await import("@/lib/mcp/oauth.server");
    await removeMcpAccessForUser(data.user_id);
  }
  await auditAdminAction({
    actorUserId: ctx.userId,
    action: data.active ? "user.activated" : "user.deactivated",
    targetUserId: data.user_id,
    after: { active: data.active },
  });
  return { ok: true };
}

// ─── Redefinir a verificação em duas etapas ─────────────────────────────────
const resetMfaInput = z.object({ user_id: dbUuid() });

export const adminResetUserMfa = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => resetMfaInput.parse(data))
  .handler(async ({ data, context }) => adminResetUserMfaFor(context, data));

/**
 * Apaga todos os apps autenticadores da pessoa (quem perdeu o celular). No
 * próximo acesso ela entra só com a senha e configura de novo. Só o super
 * admin faz isso (admin da casa não reseta colega) e fica no histórico.
 */
export async function adminResetUserMfaFor(
  ctx: { userId: string },
  data: z.infer<typeof resetMfaInput>,
) {
  await assertSuperAdmin(ctx.userId);
  if (data.user_id === ctx.userId) {
    throw new Error("Para trocar o seu próprio app, use Minha conta e segurança");
  }
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: list, error } = await supabaseAdmin.auth.admin.mfa.listFactors({
    userId: data.user_id,
  });
  if (error) throw new Error(error.message);
  const factors = list?.factors ?? [];
  for (const factor of factors) {
    const { error: deleteError } = await supabaseAdmin.auth.admin.mfa.deleteFactor({
      id: factor.id,
      userId: data.user_id,
    });
    if (deleteError) throw new Error(deleteError.message);
  }
  await auditAdminAction({
    actorUserId: ctx.userId,
    action: "user.mfa_reset",
    targetUserId: data.user_id,
    before: {
      factors: factors.map((f) => ({ id: f.id, type: f.factor_type, status: f.status })),
    },
    after: { factors: [] },
  });
  return { ok: true, removed: factors.length };
}

// ─── Excluir usuário ────────────────────────────────────────────────────────
const deleteInput = z.object({ user_id: dbUuid() });

export const adminDeleteUser = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => deleteInput.parse(data))
  .handler(async ({ data, context }) => adminDeleteUserFor(context, data));

export async function adminDeleteUserFor(
  ctx: { userId: string },
  data: z.infer<typeof deleteInput>,
) {
  await assertSuperAdmin(ctx.userId);
  if (data.user_id === ctx.userId) {
    throw new Error("Você não pode excluir sua própria conta");
  }
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  // Descobre o tenant para também limpar
  const { data: roles } = await supabaseAdmin
    .from("user_roles")
    .select("tenant_id")
    .eq("user_id", data.user_id);
  const tenantIds = (roles ?? []).map((r) => r.tenant_id).filter(Boolean) as string[];

  await auditAdminAction({
    actorUserId: ctx.userId,
    action: "user.deleted",
    targetUserId: data.user_id,
    before: { tenant_ids: tenantIds },
  });

  // Corta o MCP antes de tudo: apaga o acesso e revoga as conexões ativas.
  const { removeMcpAccessForUser } = await import("@/lib/mcp/oauth.server");
  await removeMcpAccessForUser(data.user_id);

  // Remove roles primeiro (FK protege)
  await supabaseAdmin.from("user_roles").delete().eq("user_id", data.user_id);

  // Exclui usuário do auth (cascade nas tabelas que referenciam auth.users)
  const { error } = await supabaseAdmin.auth.admin.deleteUser(data.user_id);
  if (error) throw new Error(error.message);

  // Opcional: marcar o tenant órfão como desativado. Como pode ter dados
  // que o super admin queira inspecionar, NÃO apagamos automaticamente.
  return { ok: true, removed_tenants: tenantIds };
}

const membershipInput = z.object({
  user_id: dbUuid(),
  tenant_id: dbUuid(),
  role: z.enum(["admin", "gestor", "member"]),
});

const userAccessInput = z.object({ user_id: dbUuid() });

export const adminGetUserAccesses = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => userAccessInput.parse(data))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.userId);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const [{ data: memberships, error: membershipErr }, { data: tenants, error: tenantErr }] =
      await Promise.all([
        supabaseAdmin
          .from("user_roles")
          .select("id,tenant_id,role,created_at")
          .eq("user_id", data.user_id)
          .not("tenant_id", "is", null),
        supabaseAdmin.from("tenants").select("id,nome,slug").order("nome"),
      ]);
    if (membershipErr) throw new Error(membershipErr.message);
    if (tenantErr) throw new Error(tenantErr.message);
    const tenantById = new Map((tenants ?? []).map((tenant) => [tenant.id, tenant]));
    return {
      tenants: tenants ?? [],
      memberships: (memberships ?? []).map((membership) => ({
        ...membership,
        tenant: membership.tenant_id ? tenantById.get(membership.tenant_id) : undefined,
      })),
    };
  });

export const adminAssignUserToTenant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => membershipInput.parse(data))
  .handler(async ({ data, context }) => adminAssignUserToTenantFor(context, data));

type AdminContext = { userId: string };

const LAST_ADMIN_GUARD = "Esta casa precisa de pelo menos um admin. Defina outro admin antes.";

async function countTenantAdmins(tenantId: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("role", "admin");
  if (error) throw new Error(error.message);
  return data?.length ?? 0;
}

// Body of `adminAssignUserToTenant`, exported so its guards are unit-testable.
export async function adminAssignUserToTenantFor(
  context: AdminContext,
  data: z.infer<typeof membershipInput>,
) {
  await assertSuperAdmin(context.userId);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: before, error: beforeErr } = await supabaseAdmin
    .from("user_roles")
    .select("id,user_id,tenant_id,role")
    .eq("user_id", data.user_id)
    .eq("tenant_id", data.tenant_id)
    .maybeSingle();
  if (beforeErr) throw new Error(beforeErr.message);
  // An expert's role is tied to its `experts.user_id`; changing it here
  // would leave that link behind. Experts are managed only in Experts.
  if ((before?.role as string | undefined) === "expert") throw new Error(EXPERT_MEMBER_GUARD);
  // A house may have several admins, but never zero.
  if (
    before?.role === "admin" &&
    data.role !== "admin" &&
    (await countTenantAdmins(data.tenant_id)) <= 1
  ) {
    throw new Error(LAST_ADMIN_GUARD);
  }

  const request = before
    ? supabaseAdmin.from("user_roles").update({ role: data.role }).eq("id", before.id)
    : supabaseAdmin
        .from("user_roles")
        .insert({ user_id: data.user_id, tenant_id: data.tenant_id, role: data.role });
  const { error } = await request;
  if (error) throw new Error(error.message);
  await auditAdminAction({
    actorUserId: context.userId,
    action: before ? "user_membership.updated" : "user_membership.created",
    targetUserId: data.user_id,
    tenantId: data.tenant_id,
    before,
    after: data,
  });
  return { ok: true };
}

const removeMembershipInput = z.object({ user_id: dbUuid(), tenant_id: dbUuid() });

export const adminRemoveUserFromTenant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => removeMembershipInput.parse(data))
  .handler(async ({ data, context }) => adminRemoveUserFromTenantFor(context, data));

// Body of `adminRemoveUserFromTenant`, exported so its guards are unit-testable.
export async function adminRemoveUserFromTenantFor(
  context: AdminContext,
  data: z.infer<typeof removeMembershipInput>,
) {
  await assertSuperAdmin(context.userId);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: before, error: beforeErr } = await supabaseAdmin
    .from("user_roles")
    .select("id,user_id,tenant_id,role")
    .eq("user_id", data.user_id)
    .eq("tenant_id", data.tenant_id)
    .maybeSingle();
  if (beforeErr) throw new Error(beforeErr.message);
  if (!before) throw new Error("Vínculo não encontrado");
  if ((before.role as string) === "expert") throw new Error(EXPERT_MEMBER_GUARD);
  if (before.role === "admin" && (await countTenantAdmins(data.tenant_id)) <= 1) {
    throw new Error(LAST_ADMIN_GUARD);
  }
  const { error } = await supabaseAdmin.from("user_roles").delete().eq("id", before.id);
  if (error) throw new Error(error.message);
  await auditAdminAction({
    actorUserId: context.userId,
    action: "user_membership.removed",
    targetUserId: data.user_id,
    tenantId: data.tenant_id,
    before,
  });
  return { ok: true };
}

// ─── Gerar link de "Entrar como" ────────────────────────────────────────────
const impersonateInput = z.object({ user_id: dbUuid() });

/**
 * Desligado com o 2FA obrigatório (18/12/2026): o magic link abre uma sessão
 * sem o código (aal1), que o servidor recusa e que, numa conta ainda sem app,
 * deixaria quem entrou cadastrar o próprio celular na conta da pessoa. Volta
 * com uma sessão de suporte própria (docs/ESCOPO_2FA_GOOGLE_AUTHENTICATOR_2026-12-18.md §4.2).
 */
export const IMPERSONATION_ENABLED = false;

export const adminGenerateLoginLink = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => impersonateInput.parse(data))
  .handler(async ({ data, context }) => {
    await assertSuperAdmin(context.userId);
    if (!IMPERSONATION_ENABLED) {
      throw new Error(
        "Entrar como está desligado: com a verificação em duas etapas obrigatória, o link abriria uma sessão sem o código.",
      );
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Pega o email do alvo
    const { data: target, error: getErr } = await supabaseAdmin.auth.admin.getUserById(
      data.user_id,
    );
    if (getErr) throw new Error(getErr.message);
    if (!target.user?.email) throw new Error("Usuário sem email");

    // Do not rely on Supabase's project Site URL here: it may still point to
    // localhost and would send an impersonation link to the wrong host.
    const redirectTo = (process.env.PUBLIC_APP_URL ?? "https://betleads.io").replace(/\/$/, "");
    const { data: link, error } = await supabaseAdmin.auth.admin.generateLink({
      type: "magiclink",
      email: target.user.email,
      options: { redirectTo },
    });
    if (error) throw new Error(error.message);

    // Quem entrou como quem fica no histórico (antes não ficava).
    await auditAdminAction({
      actorUserId: context.userId,
      action: "user.impersonated",
      targetUserId: data.user_id,
    });

    return { action_link: link.properties?.action_link ?? null, email: target.user.email };
  });
