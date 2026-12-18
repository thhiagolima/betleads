// F3 do 2FA — supabase/migrations/20261231104400_mfa_banco_aal2.sql:
// o PostgREST recusa token sem código (aal1) ou de sessão apagada, e o
// realtime só entrega linhas para quem passou pelo código.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MIGRATION = readFileSync(
  resolve(__dirname, "../..", "supabase/migrations/20261231104400_mfa_banco_aal2.sql"),
  "utf8",
);

const USER = "00000000-0000-4000-8000-0000000000a1";
const LIVE_SESSION = "00000000-0000-4000-8000-00000000c001";
const DEAD_SESSION = "00000000-0000-4000-8000-00000000c002";

const SCHEMA = `
  DO $$ BEGIN
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN;
    CREATE ROLE authenticator NOLOGIN;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;

  CREATE SCHEMA auth;
  CREATE TABLE auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL);
  INSERT INTO auth.sessions VALUES ('${LIVE_SESSION}', '${USER}');

  CREATE TABLE public.players (id int PRIMARY KEY, nome text);
  INSERT INTO public.players VALUES (1, 'Ana');
  ALTER TABLE public.players ENABLE ROW LEVEL SECURITY;
  CREATE POLICY players_read ON public.players FOR SELECT TO authenticated USING (true);
  GRANT SELECT ON public.players TO authenticated;
  GRANT USAGE ON SCHEMA public TO authenticated, anon;

  CREATE TABLE public.not_realtime (id int PRIMARY KEY);
  ALTER TABLE public.not_realtime ENABLE ROW LEVEL SECURITY;

  CREATE PUBLICATION supabase_realtime FOR TABLE public.players;
`;

let db: PGlite;

function claims(extra: Record<string, unknown>) {
  return JSON.stringify({ sub: USER, role: "authenticated", ...extra });
}

/** Simula uma requisição do PostgREST: papel + claims, e roda o pre-request. */
async function asRequest(role: string, jwtClaims: string | null, sql: string) {
  await db.query("begin");
  try {
    await db.query(`select set_config('request.jwt.claims', $1, true)`, [jwtClaims ?? ""]);
    await db.query(`set local role ${role}`);
    await db.query("select public.mfa_pre_request()");
    const result = await db.query<Record<string, unknown>>(sql);
    return result.rows;
  } finally {
    await db.query("rollback");
  }
}

/** Simula o realtime: papel + claims, sem o pre-request (ele não passa pelo PostgREST). */
async function asRealtime(jwtClaims: string) {
  await db.query("begin");
  try {
    await db.query(`select set_config('request.jwt.claims', $1, true)`, [jwtClaims]);
    await db.query("set local role authenticated");
    return (await db.query("select id from public.players")).rows;
  } finally {
    await db.query("rollback");
  }
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(MIGRATION);
});

afterAll(async () => {
  await db.close();
});

describe("mfa_pre_request (PostgREST)", () => {
  it("lets an aal2 token with a live session through", async () => {
    const rows = await asRequest(
      "authenticated",
      claims({ aal: "aal2", session_id: LIVE_SESSION }),
      "select id from public.players",
    );
    expect(rows).toHaveLength(1);
  });

  it("refuses an aal1 token (password only)", async () => {
    await expect(
      asRequest("authenticated", claims({ aal: "aal1", session_id: LIVE_SESSION }), "select 1"),
    ).rejects.toThrow(/MFA_REQUIRED/);
  });

  it("refuses an aal2 token whose session was deleted (revoked)", async () => {
    await expect(
      asRequest("authenticated", claims({ aal: "aal2", session_id: DEAD_SESSION }), "select 1"),
    ).rejects.toThrow(/MFA_REQUIRED/);
  });

  it("refuses a token without session_id or with garbage in it", async () => {
    await expect(asRequest("authenticated", claims({ aal: "aal2" }), "select 1")).rejects.toThrow(
      /MFA_REQUIRED/,
    );
    await expect(
      asRequest("authenticated", claims({ aal: "aal2", session_id: "x" }), "select 1"),
    ).rejects.toThrow(/MFA_REQUIRED/);
    await expect(asRequest("authenticated", null, "select 1")).rejects.toThrow(/MFA_REQUIRED/);
  });

  it("lets demo logins through without the code (live session still required)", async () => {
    const demo = { aal: "aal1", app_metadata: { is_demo_user: true } };
    await expect(
      asRequest("authenticated", claims({ ...demo, session_id: LIVE_SESSION }), "select 1"),
    ).resolves.toHaveLength(1);
    await expect(
      asRequest("authenticated", claims({ ...demo, session_id: DEAD_SESSION }), "select 1"),
    ).rejects.toThrow(/MFA_REQUIRED/);
  });

  it("does not touch anon (public pages) or service_role (server, crons, webhooks)", async () => {
    await expect(asRequest("anon", null, "select 1")).resolves.toHaveLength(1);
    await expect(asRequest("service_role", null, "select 1")).resolves.toHaveLength(1);
  });
});

describe("realtime guard", () => {
  it("creates the restrictive policy only on published tables", async () => {
    const { rows } = await db.query<{ tablename: string; permissive: string }>(
      `select tablename, permissive from pg_policies where policyname = 'mfa_aal2_guard'`,
    );
    expect(rows).toEqual([{ tablename: "players", permissive: "RESTRICTIVE" }]);
  });

  it("delivers rows only to aal2 tokens with a live session", async () => {
    expect(await asRealtime(claims({ aal: "aal2", session_id: LIVE_SESSION }))).toHaveLength(1);
    expect(await asRealtime(claims({ aal: "aal1", session_id: LIVE_SESSION }))).toHaveLength(0);
    expect(await asRealtime(claims({ aal: "aal2", session_id: DEAD_SESSION }))).toHaveLength(0);
  });

  it("is idempotent (re-running the migration keeps one policy)", async () => {
    await db.exec(MIGRATION);
    const { rows } = await db.query(
      `select 1 from pg_policies where policyname = 'mfa_aal2_guard'`,
    );
    expect(rows).toHaveLength(1);
  });
});
