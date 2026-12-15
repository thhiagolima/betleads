// PGlite test for supabase/migrations/20261231104150_rota_sms_infobip.sql:
// the env Infobip account also serves SMS (so platform_channel_defaults_check
// accepts it as the SMS default) and every default change lands in
// platform_channel_default_history, readable only by the super admin.
// Uses the full migrated database (every migration applied).
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const migratedPglitePath = "../../scripts/demo/test-support/migrated-pglite.mjs";
const { createMigratedDb } = (await import(/* @vite-ignore */ migratedPglitePath)) as {
  createMigratedDb: () => Promise<{ db: PGlite }>;
};

const SHORT_BRASIL = "00000000-0000-4000-a000-00000000a001";
const INFOBIP = "00000000-0000-4000-a000-00000000a002";
const ADMIN = "7a3f4d5c-0002-4000-9000-0000000000ad";
const OTHER = "7a3f4d5c-0002-4000-9000-0000000000ee";

let db: PGlite;

beforeAll(async () => {
  ({ db } = await createMigratedDb());
}, 180_000);

afterAll(async () => {
  await db?.close();
});

async function asAuthenticated<T>(userId: string, sql: string) {
  await db.query("BEGIN");
  try {
    await db.query(`select set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: "authenticated" }),
    ]);
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    await db.exec("SET LOCAL ROLE authenticated");
    return await db.query<T>(sql);
  } finally {
    await db.query("ROLLBACK");
  }
}

describe("rota de SMS: Infobip como padrão de SMS", () => {
  it("a conta env da Infobip atende SMS (sem duplicar o canal)", async () => {
    const { rows } = await db.query<{ channels: string[] }>(
      `select channels from public.provider_accounts where id = $1`,
      [INFOBIP],
    );
    expect(rows[0].channels.filter((c) => c === "sms")).toHaveLength(1);
    expect(rows[0].channels).toEqual(expect.arrayContaining(["email", "voice", "sms"]));
  });

  it("trocar a padrão de SMS grava o histórico (de, para, quem); salvar igual não grava", async () => {
    await db.query(
      `update public.platform_channel_defaults
         set provider_account_id = $1, updated_by = $2 where channel = 'sms'`,
      [INFOBIP, ADMIN],
    );
    await db.query(
      `update public.platform_channel_defaults set updated_at = now() where channel = 'sms'`,
    );
    await db.query(
      `update public.platform_channel_defaults
         set provider_account_id = $1, updated_by = $2 where channel = 'sms'`,
      [SHORT_BRASIL, ADMIN],
    );
    const { rows } = await db.query<{
      old_provider_account_id: string;
      new_provider_account_id: string;
      changed_by: string;
    }>(
      `select old_provider_account_id, new_provider_account_id, changed_by
         from public.platform_channel_default_history
        where channel = 'sms' and changed_by = $1
        order by id`,
      [ADMIN],
    );
    expect(rows).toEqual([
      {
        old_provider_account_id: SHORT_BRASIL,
        new_provider_account_id: INFOBIP,
        changed_by: ADMIN,
      },
      {
        old_provider_account_id: INFOBIP,
        new_provider_account_id: SHORT_BRASIL,
        changed_by: ADMIN,
      },
    ]);
  });

  it("quem não é super admin não lê nem escreve o histórico", async () => {
    const { rows } = await asAuthenticated<{ n: number }>(
      OTHER,
      `select count(*)::int as n from public.platform_channel_default_history`,
    );
    expect(rows[0].n).toBe(0);
    await expect(
      asAuthenticated(
        OTHER,
        `insert into public.platform_channel_default_history (channel) values ('sms')`,
      ),
    ).rejects.toThrow();
  });

  it("o super admin lê o histórico", async () => {
    await db.query(`insert into auth.users (id) values ($1) on conflict do nothing`, [ADMIN]);
    await db.query(
      `insert into public.user_roles (user_id, tenant_id, role) values ($1, null, 'super_admin')`,
      [ADMIN],
    );
    const { rows } = await asAuthenticated<{ n: number }>(
      ADMIN,
      `select count(*)::int as n from public.platform_channel_default_history where channel = 'sms'`,
    );
    expect(rows[0].n).toBeGreaterThanOrEqual(2);
  });
});
