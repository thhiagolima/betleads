// 2FA F1: super admin redefine o Google Authenticator de quem perdeu o celular.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  admin: null as unknown as ReturnType<typeof createFakeDb>,
  listFactors: null as unknown as ReturnType<typeof vi.fn>,
  deleteFactor: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock("@/integrations/supabase/client.server", async () => {
  const { createFakeDb } = await import("@/lib/sms-bulk.test-support");
  fake.admin = createFakeDb();
  fake.listFactors = vi.fn();
  fake.deleteFactor = vi.fn().mockResolvedValue({ data: {}, error: null });
  return {
    supabaseAdmin: {
      ...fake.admin.client,
      auth: { admin: { mfa: { listFactors: fake.listFactors, deleteFactor: fake.deleteFactor } } },
    },
  };
});

import { createFakeDb } from "@/lib/sms-bulk.test-support";
import { adminResetUserMfaFor } from "./admin.functions";

const SUPER = "00000000-0000-4000-8000-0000000000aa";
const USER = "00000000-0000-4000-8000-0000000000bb";

beforeEach(async () => {
  await import("@/integrations/supabase/client.server");
  fake.admin.reset();
  fake.admin.onRpc("is_super_admin", (args) => ({ data: args._user_id === SUPER, error: null }));
  fake.listFactors.mockReset().mockResolvedValue({
    data: {
      factors: [
        { id: "f1", factor_type: "totp", status: "verified" },
        { id: "f2", factor_type: "totp", status: "unverified" },
      ],
    },
    error: null,
  });
  fake.deleteFactor.mockClear();
});

describe("adminResetUserMfaFor", () => {
  it("refuses anyone who is not super admin and deletes nothing", async () => {
    await expect(adminResetUserMfaFor({ userId: USER }, { user_id: SUPER })).rejects.toThrow(
      /super admin/i,
    );
    expect(fake.deleteFactor).not.toHaveBeenCalled();
  });

  it("refuses resetting the super admin's own factors", async () => {
    await expect(adminResetUserMfaFor({ userId: SUPER }, { user_id: SUPER })).rejects.toThrow(
      /Minha conta/,
    );
    expect(fake.deleteFactor).not.toHaveBeenCalled();
  });

  it("deletes every factor of the user and writes the audit log", async () => {
    await expect(adminResetUserMfaFor({ userId: SUPER }, { user_id: USER })).resolves.toEqual({
      ok: true,
      removed: 2,
    });
    expect(fake.listFactors).toHaveBeenCalledWith({ userId: USER });
    expect(fake.deleteFactor).toHaveBeenCalledWith({ id: "f1", userId: USER });
    expect(fake.deleteFactor).toHaveBeenCalledWith({ id: "f2", userId: USER });
    const audit = fake.admin.rows("admin_audit_logs");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_user_id: SUPER,
      action: "user.mfa_reset",
      target_user_id: USER,
    });
  });

  it("stops and reports when Supabase refuses a deletion", async () => {
    fake.deleteFactor.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await expect(adminResetUserMfaFor({ userId: SUPER }, { user_id: USER })).rejects.toThrow(
      "boom",
    );
    expect(fake.admin.rows("admin_audit_logs")).toHaveLength(0);
  });
});
