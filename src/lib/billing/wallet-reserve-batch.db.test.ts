// Reserva de crédito em lote (supabase/migrations/20261231104500_wallet_reserve_batch.sql):
// wallet_reserve_batch passes every item through the same wallet_reserve in one
// transaction. Pins: same charge/usage as item by item, idempotent on a repeat,
// all or nothing on a refusal, conta própria free, service role only.
//
// Same migration chain and stubs as wallet-own-account.db.test.ts plus this
// migration.

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  readMigration,
  resetSession as resetDbSession,
  SCHEMA,
  SEED,
} from "./billing-db-test-support";

const MIGRATIONS = [
  "supabase/migrations/20261022100000_billing_price_book.sql",
  "supabase/migrations/20261022100100_billing_wallet.sql",
  "supabase/migrations/20261024100000_billing_wallet_settle.sql",
  "supabase/migrations/20261126100000_expert_campaigns.sql",
  "supabase/migrations/20261210100100_webpush_billing_item.sql",
  "supabase/migrations/20261231095000_own_provider_accounts.sql",
  "supabase/migrations/20261231100100_wallet_reserve_own_account.sql",
  "supabase/migrations/20261231104500_wallet_reserve_batch.sql",
].map(readMigration);

// Same stub tables as expert-campaigns.db.test.ts (20261126100000 touches
// all of these), plus a minimal provider_accounts stub that
// 20261231095000_own_provider_accounts.sql alters with owner_tenant_id.
const STUBS = `
create function public.set_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
create table public.call_history (id uuid primary key default gen_random_uuid());
create table public.email_send_logs (id uuid primary key default gen_random_uuid());
create table public.experts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  nome text not null default 'Expert',
  tipo text not null default 'restrito',
  ativo boolean not null default true,
  envio_modo text not null default 'livre',
  teto_mensal numeric(12,2)
);
create table public.sms_audiences (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  name text not null,
  description text,
  criteria jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, name)
);
create table public.sms_campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id),
  status text not null default 'agendada',
  audience_criteria jsonb,
  created_at timestamptz not null default now(),
  constraint sms_campaigns_status_chk
    check (status in ('agendada', 'enviando', 'enviado', 'falhou', 'cancelada'))
);
create table public.email_campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id),
  status text not null default 'rascunho',
  audience_filter jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create table public.call_queue (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id),
  status text not null default 'audio_ready'
);
create table public.campaign_drafts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid,
  audience_id text,
  audience_criteria jsonb,
  status text not null default 'draft',
  updated_at timestamptz not null default now()
);
create table public.players (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  email text,
  telefone text,
  affiliate_id text,
  total_depositado numeric,
  total_sacado numeric,
  ftd_em timestamptz,
  ultimo_deposito timestamptz,
  ultimo_login timestamptz,
  last_cashback_paid_at timestamptz,
  created_at timestamptz not null default now()
);
create table public.gamification_settings (
  tenant_id uuid primary key,
  level_thresholds jsonb,
  cooling_after_days int,
  sleeping_after_days int
);
create table public.deposits (tenant_id uuid, player_id uuid, status text, metodo text);
create table public.withdrawals (tenant_id uuid, player_id uuid, status text);
create table public.journey_dead_leads (tenant_id uuid, player_id uuid, revived_at timestamptz);
grant select, insert, update, delete on public.sms_audiences, public.sms_campaigns,
  public.email_campaigns to authenticated;
create table public.provider_accounts (
  id uuid primary key default gen_random_uuid()
);
`;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(SEED);
  await db.exec(STUBS);
  for (const m of MIGRATIONS) await db.exec(m);
  await resetDbSession(db);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

type Json = Record<string, unknown>;

async function asServiceRole<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec("set test.role = 'service_role'");
  try {
    return await fn();
  } finally {
    await db.exec("set test.role = ''");
  }
}

async function errorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

let tenantCounter = 0;
async function freshTenant(balance: number): Promise<string> {
  tenantCounter += 1;
  const id = `00000000-0000-4000-d000-${String(tenantCounter).padStart(12, "0")}`;
  await db.query(`insert into public.tenants (id, slug, plano) values ($1, $2, 'starter')`, [
    id,
    `reserve-batch-${tenantCounter}`,
  ]);
  await db.exec("set test.super = 'on'");
  try {
    await db.query("select public.admin_adjust_wallet($1, $2, $3, $4)", [
      id,
      balance,
      "saldo inicial",
      `adj:reserve-batch:${id}`,
    ]);
  } finally {
    await db.exec("set test.super = 'off'");
  }
  return id;
}

const entries = (tenant: string, units: number[]) =>
  units.map((u, i) => ({
    units: u,
    reference_id: `delivery:${tenant}:${i}`,
    idempotency_key: `sms-reserve:delivery:${tenant}:${i}`,
  }));

async function reserveBatch(tenant: string, items: unknown[], providerAccountId?: string) {
  const { rows } = await db.query<{ v: Json[] }>(
    providerAccountId
      ? "select public.wallet_reserve_batch($1, 'sms', 'sms_send', $2, $3) v"
      : "select public.wallet_reserve_batch($1, 'sms', 'sms_send', $2) v",
    providerAccountId ? [tenant, JSON.stringify(items), providerAccountId] : [tenant, JSON.stringify(items)],
  );
  return rows[0].v;
}

async function reserveOne(tenant: string, e: { units: number; reference_id: string; idempotency_key: string }) {
  await db.query("select public.wallet_reserve($1, 'sms', $2, 'sms_send', $3, $4)", [
    tenant,
    e.units,
    e.reference_id,
    e.idempotency_key,
  ]);
}

async function state(tenant: string) {
  const wallet = await db.query<{ balance: string }>(
    "select balance::text as balance from public.tenant_wallets where tenant_id = $1",
    [tenant],
  );
  const usage = await db.query<{ units: string; free_units_used: string; billed_amount: string }>(
    `select units::text as units, free_units_used::text as free_units_used, billed_amount::text as billed_amount
     from public.tenant_monthly_usage where tenant_id = $1 and item = 'sms'`,
    [tenant],
  );
  const ledger = await db.query<{ n: number }>(
    "select count(*)::int as n from public.wallet_ledger where tenant_id = $1 and entry_type = 'usage_reservation'",
    [tenant],
  );
  return { balance: wallet.rows[0]?.balance, usage: usage.rows[0] ?? null, reservations: ledger.rows[0].n };
}

describe("wallet_reserve_batch", () => {
  it("charges exactly what the same reservations item by item would", async () => {
    const units = [1, 2, 1, 3];
    const batched = await freshTenant(100);
    const single = await freshTenant(100);
    const results = await asServiceRole(() => reserveBatch(batched, entries(batched, units)));
    await asServiceRole(async () => {
      for (const e of entries(single, units)) await reserveOne(single, e);
    });
    expect(results).toHaveLength(4);
    expect(results.every((r) => r.idempotent === false)).toBe(true);
    const a = await state(batched);
    const b = await state(single);
    expect(a.reservations).toBe(4);
    expect(a).toEqual(b);
    expect(Number(a.balance)).toBeLessThan(100);
  });

  it("a repeated batch is idempotent: same results flagged idempotent, nothing charged again", async () => {
    const tenant = await freshTenant(100);
    const items = entries(tenant, [1, 1]);
    await asServiceRole(() => reserveBatch(tenant, items));
    const before = await state(tenant);
    const again = await asServiceRole(() => reserveBatch(tenant, items));
    expect(again.map((r) => r.idempotent)).toEqual([true, true]);
    expect(await state(tenant)).toEqual(before);
  });

  it("all or nothing: a refusal in the middle raises and reserves none of the batch", async () => {
    const tenant = await freshTenant(0.2);
    const before = await state(tenant);
    const error = await errorOf(
      asServiceRole(() => reserveBatch(tenant, entries(tenant, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]))),
    );
    expect(error).toContain("insufficient_balance");
    expect(await state(tenant)).toEqual(before);
  });

  it("conta própria: every item reserved at zero", async () => {
    const tenant = await freshTenant(1);
    const { rows } = await db.query<{ id: string }>(
      "insert into public.provider_accounts (owner_tenant_id) values ($1) returning id",
      [tenant],
    );
    const results = await asServiceRole(() => reserveBatch(tenant, entries(tenant, [1, 1, 1]), rows[0].id));
    expect(results.map((r) => r.own_account)).toEqual([true, true, true]);
    expect(Number((await state(tenant)).balance)).toBe(1);
  });

  it("service role only", async () => {
    const tenant = await freshTenant(10);
    expect(await errorOf(reserveBatch(tenant, entries(tenant, [1])))).toContain("forbidden");
  });

  it("rejects a non-array or oversized batch", async () => {
    const tenant = await freshTenant(10);
    expect(await errorOf(asServiceRole(() => reserveBatch(tenant, {} as unknown as unknown[])))).toContain(
      "invalid_wallet_reserve_batch",
    );
    expect(
      await errorOf(asServiceRole(() => reserveBatch(tenant, entries(tenant, Array(1001).fill(1))))),
    ).toContain("invalid_wallet_reserve_batch");
  });
});
