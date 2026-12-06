// Recadastro após troca de plataforma: a conta nova é unida à antiga.
// SQL tests for supabase/migrations/20261231102900_unificar_recadastro.sql

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../..");
const MIGRATION = readFileSync(
  resolve(root, "supabase/migrations/20261231102900_unificar_recadastro.sql"),
  "utf8",
);

const T = "00000000-0000-0000-0000-0000000000aa";
const OFF = "00000000-0000-0000-0000-0000000000bb";
const J = "00000000-0000-0000-0000-00000000000f";
const UUID_ID = (n: number) => `9a1b2c3d-0000-4000-8000-${String(n).padStart(12, "0")}`;

const SCHEMA = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create table public.tenants (id uuid primary key, slug text);
create table public.players (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  player_external_id text,
  nome text, email text, telefone text, cpf text, data_nascimento date, pais text,
  verificado boolean, status text, origem text, expert text, affiliate_id text, referral_code text,
  total_depositado numeric default 0, total_sacado numeric default 0, total_apostado numeric default 0,
  total_cashback_paid numeric default 0,
  ultimo_login timestamptz, ultimo_jogo timestamptz, ultimo_deposito timestamptz, ultimo_saque timestamptz,
  ftd_em timestamptz, segundo_deposito_em timestamptz, terceiro_deposito_em timestamptz,
  tags text[], risco text, vip boolean,
  saldo_carteira numeric, saldo_bloqueado numeric, saldo_bonus numeric,
  utm_source text, utm_medium text, utm_campaign text, utm_content text, utm_term text, utm_id text,
  bl_click_id text, bl_click_captured_at timestamptz,
  last_cashback_paid_at timestamptz, last_cashback_amount numeric, last_cashback_sms_template_sent text,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create unique index players_tenant_external_id_uniq on public.players (tenant_id, player_external_id)
  where player_external_id is not null;
create table public.deposits (id uuid primary key default gen_random_uuid(), tenant_id uuid,
  player_id uuid references public.players(id), valor numeric);
create table public.sms_send_logs (id uuid primary key default gen_random_uuid(), tenant_id uuid, player_id uuid);
create table public.link_dispatches (id uuid primary key default gen_random_uuid(), tenant_id uuid,
  recipient_player_id uuid references public.players(id));
create table public.journey_enrollments (id uuid primary key default gen_random_uuid(), journey_id uuid,
  player_id uuid references public.players(id), entry_key text not null, unique (journey_id, player_id, entry_key));
create table public.journey_dead_leads (tenant_id uuid, player_id uuid references public.players(id) on delete cascade,
  primary key (tenant_id, player_id));
create table public.journey_level_outbox (id bigserial primary key, player_id uuid, processed_at timestamptz,
  result text, created_at timestamptz default now());
-- Stand-in for trg_players_journey_level_transition: a total change queues a row.
create function public.queue_level() returns trigger language plpgsql as $$
begin
  insert into public.journey_level_outbox (player_id) values (new.id);
  return new;
end $$;
create trigger trg_level after update of total_depositado on public.players
  for each row when (new.total_depositado is distinct from old.total_depositado)
  execute function public.queue_level();
`;

let db: PGlite;

async function addPlayer(fields: Record<string, unknown>): Promise<string> {
  const cols = Object.keys(fields);
  const { rows } = await db.query<{ id: string }>(
    `insert into public.players (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    Object.values(fields),
  );
  return rows[0].id;
}

async function merge(player: string, cpf: string | null = null, tel: string | null = null, nome: string | null = null) {
  const { rows } = await db.query<{ kept: string | null }>(
    "select public.merge_recadastro($1, $2, $3, $4, $5) kept",
    [T, player, cpf, tel, nome],
  );
  return rows[0].kept;
}

async function exists(id: string) {
  const { rows } = await db.query("select 1 from public.players where id = $1", [id]);
  return rows.length > 0;
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(`insert into public.tenants values ('${T}', 'pixreals'), ('${OFF}', 'outra')`);
  await db.exec(MIGRATION);
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(`
    delete from public.journey_level_outbox; delete from public.journey_dead_leads;
    delete from public.journey_enrollments; delete from public.link_dispatches;
    delete from public.sms_send_logs; delete from public.deposits;
    delete from public.player_merges; delete from public.players;
  `);
});

describe("merge_recadastro", () => {
  it("liga só na casa marcada pela migração", async () => {
    const { rows } = await db.query<{ slug: string; ligado: boolean }>(
      "select slug, recadastro_legacy_id_pattern is not null ligado from public.tenants order by slug",
    );
    expect(rows).toEqual([
      { slug: "outra", ligado: false },
      { slug: "pixreals", ligado: true },
    ]);
  });

  it("une pelo CPF: a conta antiga fica com o histórico, o ID novo e os dados da nova", async () => {
    const old = await addPlayer({
      tenant_id: T, player_external_id: UUID_ID(1), nome: "maria123", cpf: "123.456.789-01",
      telefone: "5511999990001", total_depositado: 500, ftd_em: "2026-10-01T12:00:00Z",
      utm_source: "facebook", affiliate_id: "QGWTH",
    });
    const nova = await addPlayer({
      tenant_id: T, player_external_id: "23461", nome: "Maria Souza", cpf: "12345678901",
      telefone: "5511999990001", total_depositado: 80, ftd_em: "2026-12-02T10:00:00Z",
      saldo_carteira: 15, affiliate_id: "dg@x.com",
    });
    await db.exec(`
      insert into public.deposits (tenant_id, player_id, valor) values ('${T}', '${old}', 500), ('${T}', '${nova}', 80);
      insert into public.sms_send_logs (tenant_id, player_id) values ('${T}', '${nova}');
      insert into public.link_dispatches (tenant_id, recipient_player_id) values ('${T}', '${nova}');
    `);

    expect(await merge(nova)).toBe(old);
    expect(await exists(nova)).toBe(false);

    const { rows } = await db.query<any>("select * from public.players where id = $1", [old]);
    const p = rows[0];
    expect(p.player_external_id).toBe("23461");
    expect(p.nome).toBe("Maria Souza");
    expect(Number(p.total_depositado)).toBe(580);
    expect(p.ftd_em.toISOString()).toBe("2026-10-01T12:00:00.000Z");
    // One deposit before, so the new account's first deposit is the second.
    expect(p.segundo_deposito_em.toISOString()).toBe("2026-12-02T10:00:00.000Z");
    expect(Number(p.saldo_carteira)).toBe(15);
    expect(p.utm_source).toBe("facebook");
    expect(p.affiliate_id).toBe("QGWTH");

    const moved = await db.query<{ n: number }>(
      `select (select count(*) from public.deposits where player_id = $1)::int
            + (select count(*) from public.sms_send_logs where player_id = $1)::int
            + (select count(*) from public.link_dispatches where recipient_player_id = $1)::int n`,
      [old],
    );
    expect(moved.rows[0].n).toBe(4);

    const audit = await db.query<any>("select * from public.player_merges");
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      kept_player_id: old, removed_player_id: nova, removed_external_id: "23461",
      kept_previous_external_id: UUID_ID(1), match_rule: "cpf",
    });
    expect(audit.rows[0].moved).toEqual({ deposits: 1, sms_send_logs: 1, link_dispatches: 1 });
  });

  it("não manda SMS de nível por causa da soma dos totais", async () => {
    const old = await addPlayer({ tenant_id: T, player_external_id: UUID_ID(2), cpf: "11122233344", total_depositado: 900 });
    await db.exec(`insert into public.journey_level_outbox (player_id, created_at) values ('${old}', now() - interval '1 day')`);
    const nova = await addPlayer({ tenant_id: T, player_external_id: "500", cpf: "11122233344", total_depositado: 200 });

    expect(await merge(nova)).toBe(old);
    const { rows } = await db.query<{ pending: number; neutral: number }>(
      `select count(*) filter (where processed_at is null)::int pending,
              count(*) filter (where result = 'same_level')::int neutral
         from public.journey_level_outbox where player_id = $1`,
      [old],
    );
    // The old pending row (a real deposit) stays; the merge's row is closed.
    expect(rows[0]).toEqual({ pending: 1, neutral: 1 });
  });

  it("une por telefone e primeiro nome quando a conta antiga não tem CPF", async () => {
    const old = await addPlayer({ tenant_id: T, player_external_id: UUID_ID(3), nome: "João", telefone: "+55 (11) 98888-0002" });
    const nova = await addPlayer({ tenant_id: T, player_external_id: "501", nome: "Novo player" });

    expect(await merge(nova, "98765432100", "5511988880002", "joão lucas silva")).toBe(old);
    const audit = await db.query<{ match_rule: string }>("select match_rule from public.player_merges");
    expect(audit.rows[0].match_rule).toBe("telefone_nome");
  });

  it("não une por telefone se o nome difere ou se a conta antiga tem outro CPF", async () => {
    await addPlayer({ tenant_id: T, player_external_id: UUID_ID(4), nome: "Ana", telefone: "5511977770003" });
    const outroNome = await addPlayer({ tenant_id: T, player_external_id: "502", nome: "Bruno", telefone: "5511977770003" });
    expect(await merge(outroNome)).toBeNull();

    await addPlayer({ tenant_id: T, player_external_id: UUID_ID(5), nome: "Carla", cpf: "55566677788", telefone: "5511966660004" });
    const outroCpf = await addPlayer({ tenant_id: T, player_external_id: "503", nome: "Carla", cpf: "99988877766", telefone: "5511966660004" });
    expect(await merge(outroCpf)).toBeNull();
    expect(await exists(outroNome)).toBe(true);
    expect(await exists(outroCpf)).toBe(true);
  });

  it("não une quando há mais de uma conta antiga possível", async () => {
    await addPlayer({ tenant_id: T, player_external_id: UUID_ID(6), cpf: "22233344455" });
    await addPlayer({ tenant_id: T, player_external_id: UUID_ID(7), cpf: "22233344455" });
    const nova = await addPlayer({ tenant_id: T, player_external_id: "504", cpf: "22233344455" });
    expect(await merge(nova)).toBeNull();
  });

  it("não une duas contas da plataforma nova (multi-conta não é recadastro)", async () => {
    await addPlayer({ tenant_id: T, player_external_id: "600", cpf: "33344455566" });
    const segunda = await addPlayer({ tenant_id: T, player_external_id: "601", cpf: "33344455566" });
    expect(await merge(segunda)).toBeNull();
  });

  it("não faz nada em casa sem o padrão nem com conta da plataforma antiga", async () => {
    await addPlayer({ tenant_id: OFF, player_external_id: UUID_ID(8), cpf: "44455566677" });
    const nova = await addPlayer({ tenant_id: OFF, player_external_id: "700", cpf: "44455566677" });
    const { rows } = await db.query<{ kept: string | null }>(
      "select public.merge_recadastro($1, $2) kept",
      [OFF, nova],
    );
    expect(rows[0].kept).toBeNull();

    const old = await addPlayer({ tenant_id: T, player_external_id: UUID_ID(9), cpf: "77788899900" });
    expect(await merge(old)).toBeNull();
  });

  it("resolve conflitos: mesma jornada vira duas inscrições, lead morto fica o da antiga", async () => {
    const old = await addPlayer({ tenant_id: T, player_external_id: UUID_ID(10), cpf: "88899900011" });
    const nova = await addPlayer({ tenant_id: T, player_external_id: "800", cpf: "88899900011" });
    await db.exec(`
      insert into public.journey_enrollments (journey_id, player_id, entry_key) values
        ('${J}', '${old}', 'k1'), ('${J}', '${nova}', 'k1'), ('${J}', '${nova}', 'k2');
      insert into public.journey_dead_leads values ('${T}', '${old}'), ('${T}', '${nova}');
    `);

    expect(await merge(nova)).toBe(old);
    const enr = await db.query<{ entry_key: string }>(
      "select entry_key from public.journey_enrollments where player_id = $1 order by entry_key",
      [old],
    );
    expect(enr.rows.map((r) => r.entry_key)).toEqual(["k1", expect.stringMatching(/^k1:unif:/), "k2"]);
    const dead = await db.query("select 1 from public.journey_dead_leads where player_id = $1", [old]);
    expect(dead.rows).toHaveLength(1);
  });
});
