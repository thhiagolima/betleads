// MCP de jornadas §7.1: the read cores the journey screens and the MCP share.
// Every query must be filtered by the house passed in, so a journey or player
// of another house reads as "not found" / empty.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  db: null as unknown as ReturnType<
    typeof import("../mcp/ops/ops-fake-db.test-support").createOpsFakeDb
  >,
  preview: vi.fn(),
}));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createOpsFakeDb } = await import("../mcp/ops/ops-fake-db.test-support");
  fake.db = createOpsFakeDb();
  return { supabaseAdmin: fake.db.client };
});

vi.mock("../billing/pricing.server", () => ({
  getReportUnitPrices: async () => ({ sms: 0.1, email: 0.01, voice_30s: 0.5 }),
  getEffectivePrices: async () => ({ sms: { unitPrice: 0.08 } }),
}));

vi.mock("../journey-activation-preview.server", () => ({
  previewJourneyActivation: fake.preview,
}));

import {
  getJourneyActivationEstimateFor,
  getJourneyContactLimitsFor,
  getJourneyFor,
  getPlayerJourneysFor,
} from "./read.server";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const NOW = new Date("2026-12-11T15:00:00Z");

beforeEach(() => {
  fake.db.reset();
  fake.preview.mockReset();
});

function seedJourney() {
  fake.db
    .rows("journeys")
    .push(
      { id: "j1", tenant_id: A, name: "Reativação", status: "active", deleted_at: null },
      { id: "j-del", tenant_id: A, name: "Excluída", status: "paused", deleted_at: "2026-12-01" },
      { id: "j-b", tenant_id: B, name: "Outra casa", status: "active", deleted_at: null },
    );
  fake.db
    .rows("journey_steps")
    .push(
      {
        id: "s2",
        journey_id: "j1",
        tenant_id: A,
        position: 1,
        step_type: "wait",
        is_enabled: true,
      },
      { id: "s1", journey_id: "j1", tenant_id: A, position: 0, step_type: "sms", is_enabled: true },
    );
  fake.db.onRpc("journey_metrics", () => ({
    data: {
      total: 10,
      byStatus: { active: 4, completed: 6 },
      exits: { deposit: 2 },
      positions: { "0": 3 },
      recovered: 50,
      sentByChannel: { sms: 100, email: 10, voice: 2 },
    },
    error: null,
  }));
}

describe("getJourneyFor", () => {
  it("journey, ordered steps and metrics with cost (report prices) and ROI", async () => {
    seedJourney();
    const view = await getJourneyFor({ tenantId: A }, "j1");
    expect(view.journey.id).toBe("j1");
    expect(view.steps.map((step) => step.id)).toEqual(["s1", "s2"]);
    expect(view.metrics.cost).toBeCloseTo(100 * 0.1 + 10 * 0.01 + 2 * 0.5);
    expect(view.metrics.roi).toBeCloseTo(50 / 11.1);
    expect(view.metrics.byStatus).toEqual({ active: 4, completed: 6 });
    expect(fake.db.rpcCalls).toEqual([
      { fn: "journey_metrics", args: { p_tenant_id: A, p_journey_id: "j1" } },
    ]);
  });

  it("another house's or a deleted journey is not found", async () => {
    seedJourney();
    await expect(getJourneyFor({ tenantId: A }, "j-b")).rejects.toThrow("Jornada não encontrada");
    await expect(getJourneyFor({ tenantId: A }, "j-del")).rejects.toThrow("Jornada não encontrada");
  });

  it("no sends → cost 0 and ROI null", async () => {
    seedJourney();
    fake.db.onRpc("journey_metrics", () => ({ data: null, error: null }));
    const view = await getJourneyFor({ tenantId: A }, "j1");
    expect(view.metrics).toMatchObject({ total: 0, cost: 0, roi: null, recovered: 0 });
  });
});

describe("getJourneyContactLimitsFor", () => {
  it("reads the house's row, defaults without one", async () => {
    fake.db.rows("journey_contact_limits").push({
      tenant_id: A,
      max_messages_24h: 3,
      max_messages_7d: 10,
      dead_lead_enabled: true,
      dead_lead_threshold: 25,
    });
    expect(await getJourneyContactLimitsFor(A)).toEqual({
      max24h: 3,
      max7d: 10,
      deadLeadEnabled: true,
      deadLeadThreshold: 25,
    });
    const empty = await getJourneyContactLimitsFor(B);
    expect(empty).toMatchObject({ max24h: null, max7d: null, deadLeadEnabled: false });
  });
});

describe("getJourneyActivationEstimateFor", () => {
  it("prices the first send by segments and one pass per player", async () => {
    fake.preview.mockResolvedValue({
      supported: true,
      eligible: 100,
      smsSteps: 2,
      segmentsPerPass: 3,
      firstSmsSegments: 2,
    });
    expect(await getJourneyActivationEstimateFor(A, "j1")).toEqual({
      supported: true,
      eligible: 100,
      pricePerSms: 0.08,
      firstSendCost: 100 * 0.08 * 2,
      smsSteps: 2,
      costPerPlayerPass: 0.08 * 3,
    });
    expect(fake.preview).toHaveBeenCalledWith("j1", A);
  });

  it("unknown journey and preview failure have their pt-BR messages", async () => {
    fake.preview.mockResolvedValue(null);
    await expect(getJourneyActivationEstimateFor(A, "x")).rejects.toThrow(
      "Jornada não encontrada.",
    );
    fake.preview.mockRejectedValue(new Error("boom"));
    await expect(getJourneyActivationEstimateFor(A, "x")).rejects.toThrow(
      "Não foi possível estimar o impacto da publicação.",
    );
  });
});

describe("getPlayerJourneysFor", () => {
  function seedPlayer() {
    const db = fake.db;
    db.rows("journey_enrollments").push(
      {
        id: "e1",
        tenant_id: A,
        player_id: "p1",
        journey_id: "j1",
        status: "waiting",
        current_position: 0,
        next_run_at: "2026-12-12T12:00:00Z",
        entered_at: "2026-12-10T12:00:00Z",
        exited_at: null,
        completed_at: null,
        exit_reason: null,
        is_holdout: false,
        priority_paused_by_journey_id: null,
        loop_iteration: 0,
      },
      // Same player id in another house: never read.
      {
        id: "e-b",
        tenant_id: B,
        player_id: "p1",
        journey_id: "j-b",
        status: "active",
        current_position: 0,
        next_run_at: null,
        entered_at: "2026-12-10T12:00:00Z",
        exited_at: null,
        completed_at: null,
        exit_reason: null,
        is_holdout: false,
        priority_paused_by_journey_id: null,
        loop_iteration: 0,
      },
    );
    db.rows("journeys").push(
      { id: "j1", tenant_id: A, name: "Reativação" },
      { id: "j-b", tenant_id: B, name: "Outra casa" },
    );
    db.rows("journey_steps").push(
      { journey_id: "j1", tenant_id: A, position: 0, step_type: "sms", is_enabled: true },
      { journey_id: "j1", tenant_id: A, position: 2, step_type: "sms", is_enabled: true },
    );
    db.rows("sms_send_logs").push(
      {
        tenant_id: A,
        player_id: "p1",
        status: "sent",
        trigger_name: "journey:j1",
        created_at: "2026-12-11T10:00:00Z",
      },
      {
        tenant_id: A,
        player_id: "p1",
        status: "delivered",
        trigger_name: "campanha:Black Friday:123",
        created_at: "2026-12-08T10:00:00Z",
      },
      {
        tenant_id: B,
        player_id: "p1",
        status: "sent",
        trigger_name: "journey:j-b",
        created_at: "2026-12-11T11:00:00Z",
      },
    );
    db.rows("journey_contact_limits").push({
      tenant_id: A,
      max_messages_24h: 2,
      max_messages_7d: 6,
    });
  }

  it("only the house's enrollments, messages and limits", async () => {
    seedPlayer();
    const result = await getPlayerJourneysFor(A, "p1", NOW);
    expect(result.journeys.map((journey) => journey.journeyName)).toEqual(["Reativação"]);
    expect(result.messages).toEqual({
      last24h: 1,
      last7d: 2,
      limit24h: 2,
      limit7d: 6,
      byOrigin: [
        { name: "Reativação", count: 1 },
        { name: "Campanha Black Friday", count: 1 },
      ],
      lastAt: "2026-12-11T10:00:00Z",
    });
    const tenantFiltered = fake.db.queries.filter((query) => query.tenantIds !== null);
    expect(tenantFiltered).toHaveLength(fake.db.queries.length);
    expect(new Set(tenantFiltered.flatMap((query) => query.tenantIds))).toEqual(new Set([A]));
  });
});
