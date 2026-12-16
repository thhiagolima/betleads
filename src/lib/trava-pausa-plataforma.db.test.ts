// PGlite test for supabase/migrations/20261231104300_trava_pausa_plataforma.sql:
// a pause the platform put on a house's channel (locked_by_platform) cannot be
// lifted or deleted by a house user; the super admin and the platform
// (service/direct connection, auth.uid() null) still can; a super admin's own
// pause is born locked; every change lands in dispatch_pause_history.
// Uses the full migrated database (every migration applied).
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const migratedPglitePath = "../../scripts/demo/test-support/migrated-pglite.mjs";
const { createMigratedDb } = (await import(/* @vite-ignore */ migratedPglitePath)) as {
  createMigratedDb: () => Promise<{ db: PGlite }>;
};

const TENANT = "7a3f4d5c-0003-4000-9000-0000000000a1";
const HOUSE_ADMIN = "7a3f4d5c-0003-4000-9000-0000000000b1";
const SUPER_ADMIN = "7a3f4d5c-0003-4000-9000-0000000000c1";

let db: PGlite;

beforeAll(async () => {
  ({ db } = await createMigratedDb());
  await db.query(`insert into auth.users (id) values ($1), ($2)`, [HOUSE_ADMIN, SUPER_ADMIN]);
  await db.query(
    `insert into public.user_roles (user_id, role, tenant_id) values ($1, 'super_admin', null)`,
    [SUPER_ADMIN],
  );
}, 180_000);

afterAll(async () => {
  await db?.close();
});

/** Runs `sql` with auth.uid() = userId (null = platform), inside a rolled-back transaction. */
async function as(userId: string | null, sql: string, params: unknown[] = []) {
  await db.query("BEGIN");
  try {
    if (userId) {
      await db.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: userId, role: "authenticated" }),
      ]);
      await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    }
    await db.query(sql, params);
    const { rows } = await db.query<{ paused: boolean; locked_by_platform: boolean }>(
      `select paused, locked_by_platform from public.dispatch_pause_state
        where tenant_id = $1 and channel = 'sms'`,
      [TENANT],
    );
    return rows[0] ?? null;
  } finally {
    await db.query("ROLLBACK");
  }
}

async function seed(locked: boolean) {
  await db.query(`delete from public.dispatch_pause_state where tenant_id = $1`, [TENANT]);
  await db.query(
    `insert into public.dispatch_pause_state (tenant_id, channel, paused, paused_at, reason, locked_by_platform)
     values ($1, 'sms', true, now(), 'pausa manual até segunda ordem', $2)`,
    [TENANT, locked],
  );
}

const RESUME = `update public.dispatch_pause_state set paused = false, paused_at = null, reason = null
                 where tenant_id = $1 and channel = 'sms'`;

describe("trava da plataforma na pausa de canal", () => {
  it("usuário da casa não retoma uma pausa travada", async () => {
    await seed(true);
    await expect(as(HOUSE_ADMIN, RESUME, [TENANT])).rejects.toThrow(/PAUSA_TRAVADA_PLATAFORMA/);
  });

  it("usuário da casa não apaga uma pausa travada", async () => {
    await seed(true);
    await expect(
      as(HOUSE_ADMIN, `delete from public.dispatch_pause_state where tenant_id = $1`, [TENANT]),
    ).rejects.toThrow(/PAUSA_TRAVADA_PLATAFORMA/);
  });

  it("usuário da casa não tira a trava mantendo a pausa", async () => {
    await seed(true);
    const row = await as(
      HOUSE_ADMIN,
      `update public.dispatch_pause_state set locked_by_platform = false where tenant_id = $1`,
      [TENANT],
    );
    expect(row).toEqual({ paused: true, locked_by_platform: true });
  });

  it("super admin e a plataforma retomam; a trava cai junto", async () => {
    await seed(true);
    expect(await as(SUPER_ADMIN, RESUME, [TENANT])).toEqual({
      paused: false,
      locked_by_platform: false,
    });
    expect(await as(null, RESUME, [TENANT])).toEqual({ paused: false, locked_by_platform: false });
  });

  it("pausa sem trava (automática ou da casa) a casa retoma como antes", async () => {
    await seed(false);
    expect(await as(HOUSE_ADMIN, RESUME, [TENANT])).toEqual({
      paused: false,
      locked_by_platform: false,
    });
  });

  it("a casa não cria pausa travada; a pausa do super admin nasce travada", async () => {
    await db.query(`delete from public.dispatch_pause_state where tenant_id = $1`, [TENANT]);
    const insert = `insert into public.dispatch_pause_state (tenant_id, channel, paused, paused_at, locked_by_platform)
                    values ($1, 'sms', true, now(), true)`;
    expect(await as(HOUSE_ADMIN, insert, [TENANT])).toEqual({
      paused: true,
      locked_by_platform: false,
    });
    expect(
      await as(
        SUPER_ADMIN,
        `insert into public.dispatch_pause_state (tenant_id, channel, paused, paused_at)
         values ($1, 'sms', true, now())`,
        [TENANT],
      ),
    ).toEqual({ paused: true, locked_by_platform: true });
  });

  it("cada pausa e retomada fica no histórico com quem fez", async () => {
    await seed(true);
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [
      JSON.stringify({ sub: SUPER_ADMIN, role: "authenticated" }),
    ]);
    await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [SUPER_ADMIN]);
    try {
      await db.query(RESUME, [TENANT]);
    } finally {
      await db.query(`select set_config('request.jwt.claims', '', false)`);
      await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
    }
    const { rows } = await db.query<{
      old_paused: boolean | null;
      new_paused: boolean | null;
      old_locked: boolean | null;
      actor_user_id: string | null;
    }>(
      `select old_paused, new_paused, old_locked, actor_user_id
         from public.dispatch_pause_history where tenant_id = $1 order by id desc limit 1`,
      [TENANT],
    );
    expect(rows[0]).toEqual({
      old_paused: true,
      new_paused: false,
      old_locked: true,
      actor_user_id: SUPER_ADMIN,
    });
  });
});
