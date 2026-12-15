// Saldo da rota de SMS ativa da plataforma (a conta padrão do canal 'sms',
// Short Brasil ou Infobip — sms-route-active.server.ts). A cada 15 min (cron
// 20261231101900_sms_balance_monitor_cron.sql):
//   * Short Brasil: entra no painel com o login da conta padrão
//     (SHORT_BRASIL_PAINEL_USUARIO/SENHA) e lê o saldo de SMS shortcode. A API
//     da Short Brasil não tem consulta de saldo; o painel carrega o número por
//     uma chamada Sajax (rs=atualiza_box_shortcode), que é o que se chama
//     aqui, sem abrir navegador. O painel só responde em HTTP e o cookie de
//     sessão dele carrega a senha em texto: por isso o login fica só no
//     servidor e nunca vai para o banco.
//   * Infobip: GET {baseUrl}/account/1/balance da conta padrão, que devolve
//     dinheiro ({ balance, currency }). Em reais, a quantidade de SMS é
//     estimada dividindo pelo custo do provedor por SMS (billing_price_book,
//     item 'sms', provider_unit_cost).
// Cada leitura grava a rota e a conta lidas (20261231104200), então trocar a
// rota não mistura o saldo de uma com o da outra.

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { fetchWithTimeout } from "@/lib/owned-account-isolation.server";
import {
  ENV_ACCOUNT_IDS,
  infobipConfigured,
  platformDefaultAccountId,
  type InfobipAccount,
} from "@/lib/provider-accounts.server";
import { assertInfobipBaseUrl, providerFetch } from "@/lib/provider-url-policy.server";
import {
  activeSmsRoute,
  isMissingColumnError,
  smsAccountById,
} from "@/lib/sms-route-active.server";

import {
  DEFAULT_LOW_THRESHOLD,
  MAX_BALANCE_VIEWERS,
  computeBalanceStatus,
  estimateSmsFromBalance,
  parseInfobipBalance,
  parseShortcodeBalance,
  type BalanceCheckResult,
  type BalanceCheckRow,
  type BalanceStatus,
  type BalanceUserOption,
} from "./sms-balance";
import { smsRouteLabel, type SmsRouteProvider } from "./sms-route-label";

const db = () => supabaseAdmin as any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const BALANCE_RETENTION_DAYS = 30;
const STATUS_WINDOW_MS = 24 * 3_600_000;
const PANEL_TIMEOUT_MS = 15_000;
const DEFAULT_PANEL_URL = "http://painelsms.businesscode.com.br";

type PanelConfig = { baseUrl: string; usuario: string; senha: string };

function panelConfig(): PanelConfig | null {
  const usuario = process.env.SHORT_BRASIL_PAINEL_USUARIO?.trim();
  const senha = process.env.SHORT_BRASIL_PAINEL_SENHA?.trim();
  if (!usuario || !senha) return null;
  const baseUrl = (process.env.SHORT_BRASIL_PAINEL_URL?.trim() || DEFAULT_PANEL_URL).replace(/\/+$/, "");
  return { baseUrl, usuario, senha };
}

export type PanelRead = { result: BalanceCheckResult; shortcodeSms: number | null; error: string | null };

/** Uma leitura de saldo de qualquer rota (o que vai para sms_balance_checks). */
export type BalanceRead = PanelRead & {
  provider: SmsRouteProvider | null;
  providerAccountId: string | null;
  /** Saldo em dinheiro (Infobip). */
  amount: number | null;
  currency: string | null;
  /** Custo por SMS usado na estimativa (Infobip). */
  unitCost: number | null;
};

/** Cookies `nome=valor` da resposta, sem os que o painel apaga ("deleted"). */
function sessionCookies(response: Response): string {
  const jar = new Map<string, string>();
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value === "deleted") jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** Login + leitura do saldo. Nunca lança: o erro volta resumido em `error`. */
export async function readPanelBalance(
  config: PanelConfig | null = panelConfig(),
  now: Date = new Date(),
): Promise<PanelRead> {
  if (!config) {
    return {
      result: "error",
      shortcodeSms: null,
      error: "Login do painel não configurado (SHORT_BRASIL_PAINEL_USUARIO/SENHA).",
    };
  }
  const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  try {
    const login = await fetchWithTimeout(
      `${config.baseUrl}/index.php`,
      {
        method: "POST",
        headers,
        body: form({ username: config.usuario, password: config.senha, acessar_sistema: "1" }),
        redirect: "manual",
      },
      PANEL_TIMEOUT_MS,
      "Painel da Short Brasil não respondeu ao login",
    );
    const cookie = sessionCookies(login);
    const location = login.headers.get("location") ?? "";
    if (!cookie || location.includes("erro=")) {
      return { result: "login_failed", shortcodeSms: null, error: "O painel recusou o login." };
    }
    const response = await fetchWithTimeout(
      `${config.baseUrl}/rev-transferir.php`,
      {
        method: "POST",
        headers: { ...headers, Cookie: cookie },
        body: form({ rs: "atualiza_box_shortcode", rst: "", rsrnd: String(now.getTime()) }),
        redirect: "manual",
      },
      PANEL_TIMEOUT_MS,
      "Painel da Short Brasil não respondeu à leitura do saldo",
    );
    if (response.status >= 300 && response.status < 400) {
      return { result: "login_failed", shortcodeSms: null, error: "O painel encerrou a sessão." };
    }
    const body = await response.text();
    const balance = parseShortcodeBalance(body);
    if (balance == null) {
      return {
        result: "read_failed",
        shortcodeSms: null,
        error: `Saldo não encontrado na resposta do painel (HTTP ${response.status}).`,
      };
    }
    return { result: "ok", shortcodeSms: balance, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { result: "error", shortcodeSms: null, error: message.slice(0, 300) };
  }
}

const INFOBIP_TIMEOUT_MS = 15_000;

/**
 * Saldo de uma conta Infobip (GET /account/1/balance). Em reais, estima os
 * SMS pelo custo por SMS. Nunca lança: o erro volta resumido em `error`.
 */
export async function readInfobipBalance(
  account: InfobipAccount,
  unitCost: number | null,
): Promise<Omit<BalanceRead, "provider" | "providerAccountId">> {
  const failure = (result: BalanceCheckResult, error: string) => ({
    result,
    shortcodeSms: null,
    error,
    amount: null,
    currency: null,
    unitCost,
  });
  if (!infobipConfigured(account)) {
    return failure("error", "Conta Infobip sem URL base ou chave de API.");
  }
  try {
    // Contas env leem a URL do ambiente; as do banco só podem apontar para a Infobip.
    const baseUrl = ENV_ACCOUNT_IDS.has(account.id)
      ? account.baseUrl
      : assertInfobipBaseUrl(account.baseUrl);
    const response = await providerFetch(`${baseUrl}/account/1/balance`, {
      headers: { Accept: "application/json", Authorization: `App ${account.apiKey}` },
      timeoutMs: INFOBIP_TIMEOUT_MS,
    });
    if (response.status === 401) {
      return failure("login_failed", "A Infobip recusou a chave de API (401).");
    }
    if (response.status === 403) {
      return failure(
        "login_failed",
        "A chave da Infobip não tem permissão para consultar o saldo (403). Libere o escopo de saldo na chave.",
      );
    }
    if (!response.ok) {
      return failure("error", `A Infobip respondeu HTTP ${response.status} na consulta do saldo.`);
    }
    const parsed = parseInfobipBalance(await response.json().catch(() => null));
    if (!parsed) {
      return failure(
        "read_failed",
        `Saldo não encontrado na resposta da Infobip (HTTP ${response.status}).`,
      );
    }
    return {
      result: "ok",
      shortcodeSms: estimateSmsFromBalance(parsed.amount, parsed.currency, unitCost),
      error: null,
      amount: parsed.amount,
      currency: parsed.currency,
      unitCost,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure("error", message.slice(0, 300));
  }
}

/** Custo do provedor por SMS em vigor (billing_price_book, item 'sms'); null sem cadastro. */
export async function smsProviderUnitCost(now: Date): Promise<number | null> {
  const { data, error } = await db()
    .from("billing_price_book")
    .select("provider_unit_cost, valid_from")
    .eq("item", "sms")
    .lte("valid_from", now.toISOString())
    .order("valid_from", { ascending: false })
    .limit(1);
  if (error) {
    console.error("[sms-balance] custo por SMS ilegível", error.message);
    return null;
  }
  const raw = (data as Array<{ provider_unit_cost: number | string | null }> | null)?.[0]
    ?.provider_unit_cost;
  const cost = raw == null ? NaN : Number(raw);
  return Number.isFinite(cost) && cost > 0 ? cost : null;
}

/** Lê o saldo da conta de SMS (a rota ativa quando `accountId` não vem). Nunca lança. */
export async function readSmsAccountBalance(now: Date, accountId?: string): Promise<BalanceRead> {
  let id: string | null = accountId ?? null;
  try {
    id = id ?? (await platformDefaultAccountId("sms"));
    const account = await smsAccountById(id);
    if (account.provider === "infobip") {
      const read = await readInfobipBalance(account, await smsProviderUnitCost(now));
      return { ...read, provider: "infobip", providerAccountId: account.id };
    }
    const read = await readPanelBalance(panelConfig(), now);
    return {
      ...read,
      provider: "short_brasil",
      providerAccountId: account.id,
      amount: null,
      currency: null,
      unitCost: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      result: "error",
      shortcodeSms: null,
      error: `Não foi possível abrir a conta de SMS: ${message}`.slice(0, 300),
      provider: null,
      providerAccountId: id,
      amount: null,
      currency: null,
      unitCost: null,
    };
  }
}

/**
 * Uma leitura da rota ativa (ou da conta `accountId`): grava o resultado e
 * apaga as leituras mais velhas que 30 dias.
 */
export async function runSmsBalanceCheck(
  now: Date,
  options: { accountId?: string } = {},
): Promise<BalanceRead> {
  const read = await readSmsAccountBalance(now, options.accountId);
  const legacy = {
    checked_at: new Date().toISOString(),
    result: read.result,
    shortcode_sms: read.shortcodeSms,
    error: read.error,
  };
  let { error } = await db()
    .from("sms_balance_checks")
    .insert({
      ...legacy,
      provider: read.provider,
      provider_account_id: read.providerAccountId,
      balance_amount: read.amount,
      currency: read.currency,
      unit_cost: read.unitCost,
    });
  if (error && isMissingColumnError(error)) {
    // Migração 20261231104200 ainda não aplicada. A leitura da Short Brasil
    // grava como antes; a da Infobip não pode ser gravada sem a rota (ela
    // apareceria como saldo da Short Brasil).
    if (read.provider !== "short_brasil") {
      throw new Error(
        "Falta aplicar a migração 20261231104200_sms_monitor_rota.sql para gravar o saldo da Infobip.",
      );
    }
    ({ error } = await db().from("sms_balance_checks").insert(legacy));
  }
  if (error) throw new Error(error.message);
  const cutoff = new Date(now.getTime() - BALANCE_RETENTION_DAYS * 86_400_000).toISOString();
  const { error: purgeError } = await db().from("sms_balance_checks").delete().lt("checked_at", cutoff);
  if (purgeError) console.error("[sms-balance] purge failed", purgeError.message);
  return read;
}

export type BalanceSettings = {
  lowThreshold: number;
  viewerUserIds: string[];
  updatedAt: string | null;
};

export async function loadBalanceSettings(): Promise<BalanceSettings> {
  const { data, error } = await db()
    .from("sms_balance_settings")
    .select("low_threshold, viewer_user_ids, updated_at")
    .eq("id", true)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as { low_threshold: number; viewer_user_ids: string[] | null; updated_at: string } | null;
  return {
    lowThreshold: row?.low_threshold ?? DEFAULT_LOW_THRESHOLD,
    viewerUserIds: row?.viewer_user_ids ?? [],
    updatedAt: row?.updated_at ?? null,
  };
}

type AuthUser = { id: string; email?: string | null; user_metadata?: Record<string, unknown> | null };

async function listAuthUsers(): Promise<AuthUser[]> {
  const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) throw new Error(error.message);
  return (data?.users ?? []) as AuthUser[];
}

function displayName(user: AuthUser): string {
  const meta = user.user_metadata ?? {};
  const nome = meta.nome ?? meta.name ?? meta.full_name;
  if (typeof nome === "string" && nome.trim()) return nome.trim();
  return user.email ?? user.id;
}

/** Ids escolhidos na tela, só de usuários que existem, sem repetidos. Lança com a mensagem para a tela. */
export function validateViewerIds(raw: string[], users: AuthUser[]): string[] {
  const known = new Set(users.map((u) => u.id));
  const ids: string[] = [];
  for (const id of raw) {
    if (!known.has(id)) throw new Error("Um dos usuários escolhidos não existe mais. Atualize a tela.");
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_BALANCE_VIEWERS) throw new Error(`No máximo ${MAX_BALANCE_VIEWERS} usuários.`);
  return ids;
}

export async function saveBalanceSettings(
  input: { lowThreshold: number; viewerUserIds: string[] },
  userId: string,
): Promise<BalanceSettings> {
  const viewerUserIds = validateViewerIds(input.viewerUserIds, await listAuthUsers());
  const updatedAt = new Date().toISOString();
  const { error } = await db()
    .from("sms_balance_settings")
    .upsert(
      {
        id: true,
        low_threshold: input.lowThreshold,
        viewer_user_ids: viewerUserIds,
        updated_at: updatedAt,
        updated_by: userId,
      },
      { onConflict: "id" },
    );
  if (error) throw new Error(error.message);
  return { lowThreshold: input.lowThreshold, viewerUserIds, updatedAt };
}

const CHECK_COLUMNS =
  "checked_at, result, shortcode_sms, error, provider, provider_account_id, balance_amount, currency, unit_cost";
const LEGACY_CHECK_COLUMNS = "checked_at, result, shortcode_sms, error";

async function recentChecks(now: Date, limit: number): Promise<BalanceCheckRow[]> {
  const since = new Date(now.getTime() - STATUS_WINDOW_MS).toISOString();
  const query = (columns: string) =>
    db()
      .from("sms_balance_checks")
      .select(columns)
      .gte("checked_at", since)
      .order("checked_at", { ascending: false })
      .limit(limit);
  let { data, error } = await query(CHECK_COLUMNS);
  // Antes da migração 20261231104200: só leituras da Short Brasil.
  if (error && isMissingColumnError(error)) ({ data, error } = await query(LEGACY_CHECK_COLUMNS));
  if (error) throw new Error(error.message);
  return (data ?? []) as BalanceCheckRow[];
}

export async function loadBalanceStatus(now: Date): Promise<BalanceStatus> {
  const [settings, route] = await Promise.all([loadBalanceSettings(), activeSmsRoute()]);
  return computeBalanceStatus(await recentChecks(now, 120), settings.lowThreshold, now, route);
}

/**
 * Última leitura de saldo de uma conta de SMS (qualquer resultado). Leituras
 * antigas, sem conta gravada, contam para a conta env da Short Brasil
 * (`legacyAccountId`). null = nenhuma leitura guardada (30 dias).
 */
export async function latestBalanceCheckFor(
  accountId: string,
  legacyAccountId: string,
): Promise<BalanceCheckRow | null> {
  const latest = (columns: string, filter: "account" | "legacy" | "any") => {
    let q = db().from("sms_balance_checks").select(columns);
    if (filter === "account") q = q.eq("provider_account_id", accountId);
    if (filter === "legacy") q = q.is("provider_account_id", null);
    return q.order("checked_at", { ascending: false }).limit(1);
  };
  let { data, error } = await latest(CHECK_COLUMNS, "account");
  if (error && isMissingColumnError(error)) {
    // Antes da migração: toda leitura é da Short Brasil.
    if (accountId !== legacyAccountId) return null;
    ({ data, error } = await latest(LEGACY_CHECK_COLUMNS, "any"));
  } else if (!error && (data ?? []).length === 0 && accountId === legacyAccountId) {
    ({ data, error } = await latest(CHECK_COLUMNS, "legacy"));
  }
  if (error) throw new Error(error.message);
  return ((data ?? []) as BalanceCheckRow[])[0] ?? null;
}

export type BalanceOverview = {
  /** A rota ativa tem o que precisa para ler o saldo. */
  configured: boolean;
  /** O que falta configurar, em texto para a tela (null = nada). */
  configHint: string | null;
  /** Rota ativa (conta padrão de SMS da plataforma). */
  route: { provider: SmsRouteProvider; label: string; accountId: string; accountLabel: string | null };
  settings: BalanceSettings;
  /** Usuários que não são super admin, em ordem de nome. */
  users: BalanceUserOption[];
  status: BalanceStatus;
  recent: BalanceCheckRow[];
};

async function userOptions(users: AuthUser[]): Promise<BalanceUserOption[]> {
  const [roles, tenants] = await Promise.all([
    db().from("user_roles").select("user_id, tenant_id, role"),
    db().from("tenants").select("id, nome"),
  ]);
  if (roles.error) throw new Error(roles.error.message);
  if (tenants.error) throw new Error(tenants.error.message);
  const tenantName = new Map(
    ((tenants.data ?? []) as Array<{ id: string; nome: string }>).map((t) => [t.id, t.nome]),
  );
  const superAdmins = new Set<string>();
  const casas = new Map<string, Set<string>>();
  for (const row of (roles.data ?? []) as Array<{ user_id: string; tenant_id: string | null; role: string }>) {
    if (row.role === "super_admin") superAdmins.add(row.user_id);
    const nome = row.tenant_id ? tenantName.get(row.tenant_id) : null;
    if (!nome) continue;
    const set = casas.get(row.user_id) ?? new Set<string>();
    set.add(nome);
    casas.set(row.user_id, set);
  }
  return users
    .filter((u) => !superAdmins.has(u.id))
    .map((u) => ({
      userId: u.id,
      email: u.email ?? "",
      nome: displayName(u),
      casas: [...(casas.get(u.id) ?? [])].sort((a, b) => a.localeCompare(b, "pt-BR")),
    }))
    .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
}

async function routeConfig(route: {
  accountId: string;
  provider: SmsRouteProvider;
}): Promise<{ configured: boolean; configHint: string | null; accountLabel: string | null }> {
  try {
    const account = await smsAccountById(route.accountId);
    if (account.provider === "infobip") {
      return infobipConfigured(account)
        ? { configured: true, configHint: null, accountLabel: account.label }
        : {
            configured: false,
            configHint: `A conta "${account.label}" da Infobip está sem URL base ou chave de API. Sem elas o saldo não é lido.`,
            accountLabel: account.label,
          };
    }
    return panelConfig()
      ? { configured: true, configHint: null, accountLabel: account.label }
      : {
          configured: false,
          configHint:
            "O login do painel da Short Brasil não está configurado no servidor (SHORT_BRASIL_PAINEL_USUARIO e SHORT_BRASIL_PAINEL_SENHA). Sem ele o saldo não é lido.",
          accountLabel: account.label,
        };
  } catch (error) {
    return {
      configured: false,
      configHint: `Não foi possível abrir a conta padrão de SMS: ${error instanceof Error ? error.message : String(error)}`,
      accountLabel: null,
    };
  }
}

export async function loadBalanceOverview(now: Date): Promise<BalanceOverview> {
  const [settings, rows, authUsers, route] = await Promise.all([
    loadBalanceSettings(),
    recentChecks(now, 120),
    listAuthUsers(),
    activeSmsRoute(),
  ]);
  const config = await routeConfig(route);
  return {
    configured: config.configured,
    configHint: config.configHint,
    route: {
      provider: route.provider,
      label: smsRouteLabel(route.provider),
      accountId: route.accountId,
      accountLabel: config.accountLabel,
    },
    settings,
    users: await userOptions(authUsers),
    status: computeBalanceStatus(rows, settings.lowThreshold, now, route),
    recent: rows.slice(0, 20),
  };
}
