// SQL test for supabase/migrations/20261231103500_mcp_jornadas.sql (MCP de
// jornadas §5.1, §8 itens 1–2): mcp_access.areas accepts `jornadas`, and
// mcp_previews gets `area` (default financeiro, checked). Runs on PGlite over
// the same minimal stubs as mcp-grupo-schema.db.test.ts plus the real
// tenant_groups, mcp_financeiro and mcp_grupo_operacao migrations.
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readMigration } from "../billing/billing-db-test-support";

const GROUPS = readMigration("supabase/migrations/20261101100000_tenant_groups.sql");
const MCP = readMigration("supabase/migrations/20261128100000_mcp_financeiro.sql");
const GRUPO = readMigration("supabase/migrations/20261231101400_mcp_grupo_operacao.sql");
const MIGRATION = readMigration("supabase/migrations/20261231103500_mcp_jornadas.sql");

const USER = "00000000-0000-4000-8000-0000000000f1";
const TENANT = "00000000-0000-4000-8000-000000000101";

const SCHEMA = `
  DO $$ BEGIN
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;

  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY, raw_app_meta_data jsonb);
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid;
  $$;

  CREATE TABLE public.tenants (
    id uuid PRIMARY KEY,
    nome text NOT NULL,
    is_demo boolean NOT NULL DEFAULT false
  );

  CREATE TYPE public.app_role AS ENUM ('admin', 'user', 'super_admin', 'owner', 'member', 'gestor');
  CREATE TABLE public.user_roles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    tenant_id uuid,
    role public.app_role NOT NULL
  );
  CREATE OR REPLACE FUNCTION public.is_super_admin(_user_id uuid) RETURNS boolean
  LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.user_roles
      WHERE user_id = _user_id AND role = 'super_admin' AND tenant_id IS NULL
    )
  $$;

  CREATE TABLE public.players (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    nome text NOT NULL DEFAULT 'x',
    affiliate_id text,
    ftd_em timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE public.deposits (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    player_id uuid REFERENCES public.players(id),
    valor numeric NOT NULL,
    status text NOT NULL DEFAULT 'aprovado',
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE public.experts (id uuid PRIMARY KEY, tenant_id uuid, nome text NOT NULL);
  CREATE TABLE public.expert_affiliates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    expert_id uuid NOT NULL REFERENCES public.experts(id),
    affiliate_id text NOT NULL,
    unique (tenant_id, affiliate_id)
  );

  GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
`;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(GROUPS);
  await db.exec(MCP);
  await db.exec(GRUPO);
  // A grant and a finance preview made before this migration.
  await db.exec(`
    INSERT INTO public.mcp_access (user_id, level, areas) VALUES ('${USER}', 'write', '{financeiro,operacao}');
    INSERT INTO public.mcp_oauth_clients (id, client_name, redirect_uris)
      VALUES ('client-1', 'Claude', '{https://claude.ai/cb}');
    INSERT INTO public.mcp_connections (id, user_id, client_id)
      VALUES ('00000000-0000-4000-8000-00000000c001', '${USER}', 'client-1');
    INSERT INTO public.mcp_previews (code_hash, user_id, connection_id, action, tenant_id, input, snapshot, expires_at)
      VALUES ('old', '${USER}', '00000000-0000-4000-8000-00000000c001', 'custo', '${TENANT}', '{}', '{}', now());
  `);
  await db.exec(MIGRATION);
  // Idempotent: a second run changes nothing and does not fail.
  await db.exec(MIGRATION);
}, 60_000);

afterAll(async () => {
  await db.close();
});

describe("mcp_access.areas with jornadas", () => {
  it("keeps existing rows as they were", async () => {
    const { rows } = await db.query<{ areas: string[] }>(
      `select areas from public.mcp_access where user_id = $1`,
      [USER],
    );
    expect(rows[0].areas).toEqual(["financeiro", "operacao"]);
  });

  it("accepts jornadas alone or with the other areas", async () => {
    await db.query(`update public.mcp_access set areas = '{jornadas}' where user_id = $1`, [USER]);
    await db.query(
      `update public.mcp_access set areas = '{financeiro,operacao,jornadas}' where user_id = $1`,
      [USER],
    );
  });

  it("still refuses an empty list or an unknown area", async () => {
    await expect(
      db.query(`update public.mcp_access set areas = '{}' where user_id = $1`, [USER]),
    ).rejects.toThrow(/mcp_access_areas_check/);
    await expect(
      db.query(`update public.mcp_access set areas = '{jornadas,marketing}' where user_id = $1`, [
        USER,
      ]),
    ).rejects.toThrow(/mcp_access_areas_check/);
  });
});

describe("mcp_previews.area", () => {
  it("existing previews become financeiro", async () => {
    const { rows } = await db.query<{ area: string }>(
      `select area from public.mcp_previews where code_hash = 'old'`,
    );
    expect(rows[0].area).toBe("financeiro");
  });

  it("accepts a known area and refuses an unknown one", async () => {
    await db.query(
      `insert into public.mcp_previews (code_hash, user_id, connection_id, action, tenant_id, input, snapshot, expires_at, area)
       values ('j', $1, '00000000-0000-4000-8000-00000000c001', 'jornada_status', $2, '{}', '{}', now(), 'jornadas')`,
      [USER, TENANT],
    );
    await expect(
      db.query(
        `insert into public.mcp_previews (code_hash, user_id, connection_id, action, tenant_id, input, snapshot, expires_at, area)
         values ('x', $1, '00000000-0000-4000-8000-00000000c001', 'custo', $2, '{}', '{}', now(), 'marketing')`,
        [USER, TENANT],
      ),
    ).rejects.toThrow(/mcp_previews_area_check/);
  });
});
