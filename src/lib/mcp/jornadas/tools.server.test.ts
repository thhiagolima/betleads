// MCP de jornadas §6.1: the read tools over an in-memory database.
// resolverEscopoOps (the only gate, tested in ../ops/scope.server.test.ts) is
// mocked: house A is visible, anything else is refused with its message.
// House B exists in the database too and must never be read.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  db: null as unknown as ReturnType<
    typeof import("../ops/ops-fake-db.test-support").createOpsFakeDb
  >,
  preview: vi.fn(),
}));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createOpsFakeDb } = await import("../ops/ops-fake-db.test-support");
  fake.db = createOpsFakeDb();
  return { supabaseAdmin: fake.db.client };
});

vi.mock("@/lib/billing/pricing.server", () => ({
  getReportUnitPrices: async () => ({ sms: 0.1, email: 0.01, voice_30s: 0.5 }),
  getEffectivePrices: async () => ({ sms: { unitPrice: 0.08 } }),
}));

vi.mock("@/lib/journey-activation-preview.server", () => ({
  previewJourneyActivation: fake.preview,
}));

vi.mock("../ops/scope.server", () => ({
  resolverEscopoOps: vi.fn(),
}));

import type { McpIdentity } from "../access.server";
import { resolverEscopoOps, type CasaOps } from "../ops/scope.server";
import { diferencas, formatarJornada } from "./configuracao.server";
import { JORNADAS_TOOLS } from "./registry.server";
import { horaBrasilia, jornadaFila, jornadaLeads, leadJornadas } from "./tools-fila.server";
import {
  estimativaAtivacao,
  jornadaDetalhe,
  jornadaEtapasResultados,
  limitesContato,
  listarJornadas,
} from "./tools-jornada.server";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const J1 = "00000000-0000-4000-8000-000000000001";
const REV = "00000000-0000-4000-8000-000000000002";
const APPLIED = "00000000-0000-4000-8000-000000000003";
const DELETED = "00000000-0000-4000-8000-000000000004";
const OTHER = "00000000-0000-4000-8000-000000000005";
const WINNER = "00000000-0000-4000-8000-000000000006";
const JB = "00000000-0000-4000-8000-0000000000b1";

const casaA: CasaOps = {
  id: A,
  nome: "Alfa",
  moeda: "BRL",
  status: "active",
  isDemo: false,
  grupo: null,
};

const identity: McpIdentity = {
  userId: "user-1",
  connectionId: "conn",
  clientId: "client",
  level: "read",
  areas: ["jornadas"],
};

// 2026-12-11 12:00 in Brasília.
const NOW = new Date("2026-12-11T15:00:00Z");

const mockedResolver = vi.mocked(resolverEscopoOps);

function tenantIdsRead() {
  return new Set(fake.db.queries.flatMap((q) => q.tenantIds ?? []));
}

function journey(overrides: Record<string, unknown>) {
  return {
    tenant_id: A,
    name: "Reativação 7 dias",
    description: null,
    status: "active",
    version: 3,
    revision_of: null,
    deleted_at: null,
    trigger_type: "inactivity",
    trigger_config: { days: 7 },
    entry_rules: {},
    exit_rules: { deposit: true },
    daily_limit: 500,
    cooldown_hours: 72,
    journey_priority: 4,
    conflict_family: null,
    conflict_policy: "exclusive",
    ends_at: null,
    holdout_percent: 0,
    conversion_objective: "reactivation",
    express: false,
    activated_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function seed() {
  const db = fake.db;
  db.rows("journeys").push(
    journey({ id: J1 }),
    journey({
      id: REV,
      status: "draft",
      version: 4,
      revision_of: J1,
      daily_limit: 300,
      updated_at: "2026-12-10T00:00:00Z",
    }),
    journey({ id: APPLIED, status: "archived", version: 2, revision_of: J1 }),
    journey({ id: DELETED, status: "paused", deleted_at: "2026-12-05T00:00:00Z" }),
    journey({ id: WINNER, name: "Boas-vindas", journey_priority: 1 }),
    journey({ id: JB, tenant_id: B, name: "Outra casa" }),
  );
  db.rows("journey_steps").push(
    {
      id: "s0",
      journey_id: J1,
      tenant_id: A,
      position: 0,
      step_type: "sms",
      is_enabled: true,
      label: null,
      config: { content: "Volta! {{link}}", track_links: true },
    },
    {
      id: "s1",
      journey_id: J1,
      tenant_id: A,
      position: 1,
      step_type: "wait",
      is_enabled: true,
      label: null,
      config: { delay_seconds: 86400, until_time: "09:00" },
    },
    {
      id: "s2",
      journey_id: J1,
      tenant_id: A,
      position: 2,
      step_type: "sms",
      is_enabled: true,
      label: null,
      config: { content: "Bônus esperando", variants: ["Bônus esperando", "Seu bônus"] },
    },
    {
      id: "s3",
      journey_id: J1,
      tenant_id: A,
      position: 3,
      step_type: "end",
      is_enabled: true,
      label: null,
      config: { loop_to_position: 0 },
    },
    // The revision: SMS 2 text changed, wait step longer, no end step.
    {
      id: "r0",
      journey_id: REV,
      tenant_id: A,
      position: 0,
      step_type: "sms",
      is_enabled: true,
      label: null,
      config: { content: "Volta! {{link}}", track_links: true },
    },
    {
      id: "r1",
      journey_id: REV,
      tenant_id: A,
      position: 1,
      step_type: "wait",
      is_enabled: true,
      label: null,
      config: { delay_seconds: 172800, until_time: "09:00" },
    },
    {
      id: "r2",
      journey_id: REV,
      tenant_id: A,
      position: 2,
      step_type: "sms",
      is_enabled: true,
      label: null,
      config: { content: "Seu bônus vence hoje {{link}}" },
    },
  );
  db.onRpc("journey_metrics", () => ({
    data: {
      total: 10,
      byStatus: { active: 4, completed: 6 },
      exits: { deposit: 2 },
      positions: { "0": 3 },
      recovered: 50,
      sentByChannel: { sms: 100 },
    },
    error: null,
  }));
}

beforeEach(() => {
  fake.db.reset();
  fake.preview.mockReset();
  mockedResolver.mockReset();
  mockedResolver.mockImplementation(async (_user, escopo) => {
    if (escopo.tipo === "casa" && escopo.id === A) return { casas: [casaA], rotulo: "Alfa" };
    throw new Error("Você não tem acesso à operação desta casa.");
  });
});

describe("registry", () => {
  it("has the 8 read tools of §6.1", () => {
    expect(JORNADAS_TOOLS.map((tool) => tool.name)).toEqual([
      "listar_jornadas",
      "jornada_detalhe",
      "jornada_etapas_resultados",
      "jornada_fila",
      "jornada_leads",
      "lead_jornadas",
      "limites_contato",
      "estimativa_ativacao",
    ]);
  });
});

describe("gate", () => {
  it("a house the user can't see is refused before any read", async () => {
    seed();
    const args = { casa: B, jornada: JB };
    const tools = [jornadaDetalhe, jornadaFila, jornadaLeads, estimativaAtivacao] as Array<
      (identity: McpIdentity, args: unknown) => Promise<unknown>
    >;
    for (const run of tools) {
      fake.db.queries.length = 0;
      await expect(run(identity, args)).rejects.toThrow(
        "Você não tem acesso à operação desta casa.",
      );
      expect(fake.db.queries).toHaveLength(0);
    }
    await expect(limitesContato(identity, { casa: B })).rejects.toThrow("não tem acesso");
    await expect(leadJornadas(identity, { casa: B, id_externo: "x" })).rejects.toThrow(
      "não tem acesso",
    );
  });

  it("another house's journey (by id), a deleted one or an unknown one is not found", async () => {
    seed();
    for (const jornada of [JB, DELETED, OTHER]) {
      await expect(jornadaDetalhe(identity, { casa: A, jornada })).rejects.toThrow(
        "Jornada não encontrada.",
      );
    }
    expect(tenantIdsRead()).toEqual(new Set([A]));
  });

  it("an applied revision is hidden: points to the original", async () => {
    seed();
    await expect(jornadaFila(identity, { casa: A, jornada: APPLIED })).rejects.toThrow(
      `Esta revisão já foi aplicada; o conteúdo dela está na jornada original (${J1}).`,
    );
  });
});

describe("listar_jornadas", () => {
  it("adds revisao_aberta to the original and revisao_de to the revision", async () => {
    seed();
    fake.db.onRpc("list_journey_metrics", () => ({ data: [], error: null }));
    const result = await listarJornadas(identity, { escopo: { tipo: "casa", id: A } }, NOW);
    const byId = new Map(result.jornadas.map((j) => [j.id, j]));
    expect(byId.get(J1)).toMatchObject({
      revisao_aberta: { id: REV, versao: 4 },
      revisao_de: null,
    });
    expect(byId.get(REV)).toMatchObject({ revisao_aberta: null, revisao_de: J1 });
    // Applied and deleted journeys are not listed; nor another house's.
    expect(byId.has(APPLIED)).toBe(false);
    expect(byId.has(DELETED)).toBe(false);
    expect(byId.has(JB)).toBe(false);
    expect(tenantIdsRead()).toEqual(new Set([A]));
  });
});

describe("jornada_detalhe", () => {
  it("configuration in pt-BR, metrics, send hours and the open revision's differences", async () => {
    seed();
    const result = await jornadaDetalhe(identity, { casa: A, jornada: J1 });
    expect(result.configuracao).toMatchObject({
      nome: "Reativação 7 dias",
      status: "active",
      versao: 3,
      gatilho: { tipo: "inactivity", config: { days: 7 } },
      limite_diario: 500,
      intervalo_horas: 72,
      prioridade: 4,
      trava: "sem_trava",
      objetivo: "reactivation",
    });
    expect(result.configuracao.etapas).toEqual([
      {
        posicao: 0,
        tipo: "sms",
        ligada: true,
        texto: "Volta! {{link}}",
        variantes: [],
        encurtar_links: true,
        remetente: null,
        dominio_curto: null,
        tem_link: true,
      },
      { posicao: 1, tipo: "espera", ligada: true, segundos: 86400, ate_horario: "09:00" },
      {
        posicao: 2,
        tipo: "sms",
        ligada: true,
        texto: "Bônus esperando",
        variantes: ["Bônus esperando", "Seu bônus"],
        encurtar_links: true,
        remetente: null,
        dominio_curto: null,
        tem_link: false,
      },
      { posicao: 3, tipo: "fim", ligada: true, voltar_para_etapa: 0, max_voltas: 2 },
    ]);
    expect(result.metricas_desde_o_inicio).toMatchObject({
      inscritos: { total: 10, por_status: { active: 4, completed: 6 } },
      saidas_por_motivo: { deposit: 2 },
      enviados_por_canal: [{ canal: "sms", enviados: 100 }],
      custo_brl: 10,
      receita_recuperada: 50,
      roi: 5,
    });
    expect(result.horario_envio).toContain("das 08h às 22h");
    expect(result.revisao_aberta).toMatchObject({ id: REV, versao: 4, original: J1 });
    expect(result.revisao_aberta!.diferencas).toEqual([
      { campo: "limite_diario", antes: 500, depois: 300 },
      { etapa: 1, mudanca: "alterada", campo: "segundos", antes: 86400, depois: 172800 },
      {
        etapa: 2,
        mudanca: "alterada",
        campo: "texto",
        antes: "Bônus esperando",
        depois: "Seu bônus vence hoje {{link}}",
      },
      {
        etapa: 2,
        mudanca: "alterada",
        campo: "variantes",
        antes: ["Bônus esperando", "Seu bônus"],
        depois: [],
      },
      { etapa: 2, mudanca: "alterada", campo: "tem_link", antes: false, depois: true },
      expect.objectContaining({ etapa: 3, mudanca: "removida" }),
    ]);
    expect(tenantIdsRead()).toEqual(new Set([A]));
  });

  it("asked for the revision itself: compared to its original, no ROI outside BRL", async () => {
    seed();
    mockedResolver.mockResolvedValue({ casas: [{ ...casaA, moeda: "ARS" }], rotulo: "Alfa" });
    const result = await jornadaDetalhe(identity, { casa: A, jornada: REV });
    expect(result.configuracao.revisao_de).toBe(J1);
    expect(result.revisao_aberta).toMatchObject({ id: REV, original: J1, configuracao: null });
    expect(result.metricas_desde_o_inicio.roi).toBeNull();
  });

  it("warns when the screen left more than one open revision", async () => {
    seed();
    fake.db.rows("journeys").push(
      journey({
        id: OTHER,
        status: "draft",
        version: 5,
        revision_of: J1,
        updated_at: "2026-12-11T00:00:00Z",
      }),
    );
    const result = await jornadaDetalhe(identity, { casa: A, jornada: J1 });
    expect(result.revisao_aberta).toMatchObject({ id: OTHER });
    expect(result.avisos[0]).toContain("Há 2 revisões abertas");
  });
});

describe("configuracao", () => {
  it("pause_lower_priority is com_prioridade; nothing changed → no differences", () => {
    const row = journey({ id: J1, conflict_policy: "pause_lower_priority" });
    const config = formatarJornada(row as never, []);
    expect(config.trava).toBe("com_prioridade");
    expect(diferencas(config, config)).toEqual([]);
  });
});

describe("jornada_etapas_resultados", () => {
  it("sums the Central per step position in the period; -1 is sem etapa", async () => {
    seed();
    const base = {
      tenant_id: A,
      source_type: "journey",
      source_id: J1,
      source_key: J1,
      player_state: "ativo",
      sent: 0,
      failed: 0,
      cost: 0,
      recipients: 0,
      human_clicks: 0,
      direct_conversions: 0,
      direct_revenue: 0,
    };
    fake.db.rows("crm_results_daily").push(
      { ...base, metric_date: "2026-12-09", step_position: 0, sent: 10, cost: 0.8, recipients: 10 },
      { ...base, metric_date: "2026-12-10", step_position: 0, sent: 5, failed: 1, cost: 0.4 },
      { ...base, metric_date: "2026-12-10", step_position: 2, sent: 3, human_clicks: 2 },
      {
        ...base,
        metric_date: "2026-12-10",
        step_position: -1,
        direct_conversions: 1,
        direct_revenue: 40,
      },
      // Out of the period and another house: ignored.
      { ...base, metric_date: "2026-11-01", step_position: 0, sent: 99 },
      { ...base, tenant_id: B, metric_date: "2026-12-10", step_position: 0, sent: 99 },
    );
    const result = await jornadaEtapasResultados(
      identity,
      { casa: A, jornada: J1, periodo: { preset: "7d" } },
      NOW,
    );
    expect(result.etapas.map((e) => [e.posicao, e.tipo, e.enviados])).toEqual([
      [-1, "sem etapa", 0],
      [0, "sms", 15],
      [2, "sms", 3],
    ]);
    expect(result.etapas[1]).toMatchObject({ falhas: 1, custo_brl: 1.2, destinatarios: 10 });
    expect(result.totais).toMatchObject({
      enviados: 18,
      conversoes_diretas: 1,
      receita_direta: 40,
    });
    expect(tenantIdsRead()).toEqual(new Set([A]));
  });
});

describe("jornada_fila", () => {
  function enrollment(id: string, overrides: Record<string, unknown>) {
    return {
      id,
      tenant_id: A,
      journey_id: J1,
      player_id: `p-${id}`,
      status: "waiting",
      current_position: 1,
      next_run_at: null,
      priority_paused_by_journey_id: null,
      entered_at: "2026-12-01T00:00:00Z",
      ...overrides,
    };
  }

  it("by step, priority winner, balance holds and next sends by hour", async () => {
    seed();
    fake.db
      .rows("journey_enrollments")
      .push(
        enrollment("e1", {
          status: "active",
          current_position: 0,
          next_run_at: "2026-12-11T14:00:00Z",
        }),
        enrollment("e2", { next_run_at: "2026-12-11T16:10:00Z" }),
        enrollment("e3", { next_run_at: "2026-12-11T16:50:00Z" }),
        enrollment("e4", { next_run_at: "2026-12-13T00:00:00Z" }),
        enrollment("e5", { status: "paused_by_priority", priority_paused_by_journey_id: WINNER }),
        enrollment("e6", { status: "failed", current_position: 2 }),
        enrollment("e7", { status: "completed" }),
        enrollment("e-b", { tenant_id: B, journey_id: JB }),
      );
    fake.db.rows("journey_events").push(
      // e2: latest deferral is the balance, on its current step → held.
      {
        enrollment_id: "e2",
        event_type: "step_deferred",
        detail: { reason: "cooldown", step_position: 1 },
        created_at: "2026-12-10T00:00:00Z",
      },
      {
        enrollment_id: "e2",
        event_type: "step_deferred",
        detail: { reason: "saldo_insuficiente", step_position: 1 },
        created_at: "2026-12-11T14:00:00Z",
      },
      // e3: balance deferral on an older step → not held now.
      {
        enrollment_id: "e3",
        event_type: "step_deferred",
        detail: { reason: "saldo_insuficiente", step_position: 0 },
        created_at: "2026-12-11T13:00:00Z",
      },
    );
    fake.db.rows("tenant_wallets").push({ tenant_id: A, balance: 0 });

    const result = await jornadaFila(identity, { casa: A, jornada: J1 }, NOW);
    expect(result.agora).toEqual({
      ativos: 1,
      esperando: 3,
      segurados_por_prioridade: 1,
      falhas: 1,
      prontos_para_envio: 1,
    });
    expect(result.por_etapa).toEqual([
      { posicao: 0, tipo: "sms", ativos: 1, esperando: 0, segurados_por_prioridade: 0, falhas: 0 },
      {
        posicao: 1,
        tipo: "espera",
        ativos: 0,
        esperando: 3,
        segurados_por_prioridade: 1,
        falhas: 0,
      },
      { posicao: 2, tipo: "sms", ativos: 0, esperando: 0, segurados_por_prioridade: 0, falhas: 1 },
    ]);
    expect(result.segurados_por_prioridade).toEqual([
      { jornada_que_venceu: { id: WINNER, nome: "Boas-vindas" }, inscritos: 1 },
    ]);
    expect(result.segurados_por_saldo).toEqual({
      inscritos: 1,
      verificados: 3,
      amostra: false,
      carteira_brl: 0,
    });
    expect(result.proximos_envios_24h).toEqual([{ hora: "2026-12-11 13:00", inscritos: 2 }]);
    expect(result.parcial).toBe(false);
    expect(tenantIdsRead()).toEqual(new Set([A]));
  });

  it("horaBrasilia is UTC-3", () => {
    expect(horaBrasilia("2026-12-11T02:30:00Z")).toBe("2026-12-10 23:00");
  });
});

describe("jornada_leads", () => {
  it("name and phone of the house's players, filters, limit and truncado", async () => {
    seed();
    fake.db.rows("journey_enrollments").push(
      {
        id: "e1",
        tenant_id: A,
        journey_id: J1,
        player_id: "p1",
        status: "exited",
        current_position: 2,
        entered_at: "2026-12-02T00:00:00Z",
        next_run_at: null,
        exit_reason: "deposit",
        loop_iteration: 1,
        is_holdout: false,
        priority_paused_by_journey_id: null,
      },
      {
        id: "e2",
        tenant_id: A,
        journey_id: J1,
        player_id: "p2",
        status: "paused_by_priority",
        current_position: 1,
        entered_at: "2026-12-03T00:00:00Z",
        next_run_at: "2026-12-12T00:00:00Z",
        exit_reason: null,
        loop_iteration: 0,
        is_holdout: true,
        priority_paused_by_journey_id: WINNER,
      },
    );
    fake.db
      .rows("players")
      .push(
        {
          id: "p1",
          tenant_id: A,
          nome: "Ana",
          telefone: "+5511987654321",
          player_external_id: "x1",
        },
        {
          id: "p2",
          tenant_id: A,
          nome: "Bia",
          telefone: "+5511912345678",
          player_external_id: "x2",
        },
      );
    const all = await jornadaLeads(identity, { casa: A, jornada: J1, limite: 1 });
    expect(all.truncado).toBe(true);
    expect(all.leads).toEqual([
      {
        inscricao: "e2",
        nome: "Bia",
        telefone: "+5511912345678",
        id_externo: "x2",
        status: "paused_by_priority",
        status_texto: "pausada por outra jornada",
        etapa: 1,
        entrou_em: "2026-12-03T00:00:00Z",
        proximo_envio: "2026-12-12T00:00:00Z",
        motivo_saida: null,
        motivo_saida_texto: null,
        volta: 0,
        holdout: true,
        segurada_por: { id: WINNER, nome: "Boas-vindas" },
      },
    ]);
    const saiu = await jornadaLeads(identity, { casa: A, jornada: J1, status: "exited" });
    expect(saiu.leads.map((l) => [l.nome, l.motivo_saida_texto])).toEqual([["Ana", "depositou"]]);
    const etapa = await jornadaLeads(identity, { casa: A, jornada: J1, etapa: 1 });
    expect(etapa.leads.map((l) => l.inscricao)).toEqual(["e2"]);
    expect(etapa.truncado).toBe(false);
    expect(tenantIdsRead()).toEqual(new Set([A]));
  });
});

describe("lead_jornadas", () => {
  function seedPlayers() {
    seed();
    fake.db
      .rows("players")
      .push(
        {
          id: "p1",
          tenant_id: A,
          nome: "Ana",
          telefone: "+5511987654321",
          player_external_id: "x1",
        },
        {
          id: "p2",
          tenant_id: A,
          nome: "Ana 2",
          telefone: "+5511900000000",
          player_external_id: "x2",
        },
        {
          id: "p3",
          tenant_id: A,
          nome: "Ana 3",
          telefone: "+5511900000000",
          player_external_id: "x3",
        },
        {
          id: "p-b",
          tenant_id: B,
          nome: "Outra",
          telefone: "+5511987654321",
          player_external_id: "x1",
        },
      );
    fake.db.rows("journey_enrollments").push({
      id: "e1",
      tenant_id: A,
      player_id: "p1",
      journey_id: J1,
      status: "waiting",
      current_position: 1,
      next_run_at: "2026-12-12T12:00:00Z",
      entered_at: "2026-12-10T12:00:00Z",
      exited_at: null,
      completed_at: null,
      exit_reason: null,
      is_holdout: false,
      priority_paused_by_journey_id: null,
      loop_iteration: 0,
    });
  }

  it("finds the lead by phone (normalized) and returns its journeys", async () => {
    seedPlayers();
    const result = await leadJornadas(identity, { casa: A, telefone: "(11) 98765-4321" }, NOW);
    expect(result.lead).toEqual({ nome: "Ana", telefone: "+5511987654321", id_externo: "x1" });
    expect(result.jornadas).toEqual([
      expect.objectContaining({
        jornada: { id: J1, nome: "Reativação 7 dias" },
        em_andamento: true,
        etapa: "Etapa 2 de 2",
      }),
    ]);
    expect(result.mensagens_sms).toMatchObject({ ultimas_24h: 0, ultimos_7_dias: 0 });
    expect(tenantIdsRead()).toEqual(new Set([A]));
  });

  it("several players with the phone → candidates; by id_externo → one", async () => {
    seedPlayers();
    const many = await leadJornadas(identity, { casa: A, telefone: "11900000000" }, NOW);
    expect(many.lead).toBeNull();
    expect(many.candidatos).toEqual([
      { id_externo: "x2", nome: "Ana 2" },
      { id_externo: "x3", nome: "Ana 3" },
    ]);
    const one = await leadJornadas(identity, { casa: A, id_externo: "x3" }, NOW);
    expect(one.lead).toMatchObject({ nome: "Ana 3" });
  });

  it("unknown lead, bad phone and missing both have pt-BR errors", async () => {
    seedPlayers();
    await expect(leadJornadas(identity, { casa: A, id_externo: "nada" })).rejects.toThrow(
      "Lead não encontrado nesta casa.",
    );
    await expect(leadJornadas(identity, { casa: A, telefone: "123" })).rejects.toThrow(
      "Telefone inválido.",
    );
    await expect(leadJornadas(identity, { casa: A })).rejects.toThrow(
      "Informe o telefone ou o id_externo do lead.",
    );
  });
});

describe("limites_contato and estimativa_ativacao", () => {
  it("limits of the house", async () => {
    fake.db.rows("journey_contact_limits").push({
      tenant_id: A,
      max_messages_24h: 2,
      max_messages_7d: 6,
      dead_lead_enabled: true,
      dead_lead_threshold: 10,
    });
    expect(await limitesContato(identity, { casa: A })).toMatchObject({
      max_24h: 2,
      max_7d: 6,
      lead_morto: true,
      limite_lead_morto: 10,
    });
  });

  it("estimate with the base, and only new leads", async () => {
    seed();
    fake.preview.mockResolvedValue({
      supported: true,
      eligible: 100,
      smsSteps: 2,
      segmentsPerPass: 3,
      firstSmsSegments: 1,
    });
    const base = await estimativaAtivacao(identity, { casa: A, jornada: J1 });
    expect(base).toMatchObject({
      entrada: "incluir_base",
      base_elegivel: 100,
      entram_agora: 100,
      preco_sms_brl: 0.08,
      custo_primeiro_envio_brl: 8,
      custo_por_lead_fluxo_completo_brl: 0.24,
    });
    const novos = await estimativaAtivacao(identity, { casa: A, jornada: J1, entrada: "so_novos" });
    expect(novos).toMatchObject({ entram_agora: 0, custo_primeiro_envio_brl: 0 });
    expect(fake.preview).toHaveBeenCalledWith(J1, A);
    await expect(estimativaAtivacao(identity, { casa: A, jornada: DELETED })).rejects.toThrow(
      "Jornada não encontrada.",
    );
  });
});
