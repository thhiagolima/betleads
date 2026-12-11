// A Short Brasil timeout stays charged while the provider's id may still
// arrive in a callback; without an id after SMS_TIMEOUT_ID_WAIT_HOURS it is
// refunded (rule of 2026-12-11: charge only the SMS that get a Short Brasil id).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, installCreditLedger } from "./sms-bulk.test-support";

const fake = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof createFakeDb> }));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createFakeDb } = await import("./sms-bulk.test-support");
  fake.db = createFakeDb();
  return { supabaseAdmin: fake.db.client };
});

import { refundTimedOutSmsWithoutProviderId, SMS_TIMEOUT_ID_WAIT_HOURS } from "./sms.functions";

const TENANT = "00000000-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-12-11T15:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

let wallet: ReturnType<typeof installCreditLedger>;

function timedOut(id: string, createdAt: string, providerMessageId: string | null = null) {
  const reference = `delivery:${id}`;
  fake.db.rows("wallet_ledger").push({
    tenant_id: TENANT,
    idempotency_key: `sms-reserve:${reference}`,
    reference_id: reference,
    units: 1,
    amount: -0.08,
    entry_type: "usage_reservation",
  });
  fake.db.rows("sms_send_logs").push({
    id,
    tenant_id: TENANT,
    provider: "short-brasil",
    status: "sent",
    provider_message_id: providerMessageId,
    billed_units: 1,
    created_at: createdAt,
    provider_response: { billing_reference_id: reference, credit_reserved: true, outcome_unknown: true },
  });
}

const log = (id: string) => fake.db.rows("sms_send_logs").find((row) => row.id === id)!;

describe("refundTimedOutSmsWithoutProviderId", () => {
  beforeEach(() => {
    fake.db.reset();
    wallet = installCreditLedger(fake.db);
  });

  it("refunds only timeouts older than the wait window that never got an id", async () => {
    timedOut("old-no-id", hoursAgo(SMS_TIMEOUT_ID_WAIT_HOURS + 1));
    timedOut("old-with-id", hoursAgo(SMS_TIMEOUT_ID_WAIT_HOURS + 1), "0000237800004695abc");
    timedOut("recent-no-id", hoursAgo(1));

    const result = await refundTimedOutSmsWithoutProviderId({ now: NOW });

    expect(result).toEqual({ refunded: 1 });
    expect(log("old-no-id")).toMatchObject({ status: "error", billed_units: 0 });
    expect(log("old-with-id")).toMatchObject({ status: "sent", billed_units: 1 });
    expect(log("recent-no-id")).toMatchObject({ status: "sent", billed_units: 1 });
    expect(wallet.charged()).toBe(2);
  });

  it("running again refunds nothing twice", async () => {
    timedOut("old-no-id", hoursAgo(SMS_TIMEOUT_ID_WAIT_HOURS + 1));
    await refundTimedOutSmsWithoutProviderId({ now: NOW });
    expect(await refundTimedOutSmsWithoutProviderId({ now: NOW })).toEqual({ refunded: 0 });
    expect(wallet.charged()).toBe(0);
  });
});
