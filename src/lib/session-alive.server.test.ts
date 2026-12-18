import { beforeEach, describe, expect, it, vi } from "vitest";
import { isSessionAlive, resetSessionAliveCache } from "./session-alive.server";
import { isSessionRevokedError, SESSION_REVOKED_ERROR } from "./mfa-guard";

const base = { url: "https://x.supabase.co", apiKey: "pk" };

function respond(status: number, body: unknown = {}) {
  return vi.fn(
    async () => new Response(JSON.stringify(body), { status }),
  ) as unknown as typeof fetch;
}

beforeEach(() => resetSessionAliveCache());

describe("isSessionAlive", () => {
  it("true when the Auth knows the session, asking /auth/v1/user with the token", async () => {
    const fetchImpl = respond(200, { id: "u1" });
    await expect(isSessionAlive("tok", { ...base, fetchImpl })).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://x.supabase.co/auth/v1/user",
      expect.objectContaining({ headers: { apikey: "pk", Authorization: "Bearer tok" } }),
    );
  });

  it("false when the session was deleted (revoked), the user banned or gone", async () => {
    for (const code of ["session_not_found", "user_banned", "user_not_found"]) {
      resetSessionAliveCache();
      const fetchImpl = respond(403, { error_code: code });
      await expect(isSessionAlive("tok", { ...base, fetchImpl })).resolves.toBe(false);
    }
  });

  it("does not block on other errors (expired token, Auth down, network)", async () => {
    await expect(
      isSessionAlive("tok", { ...base, fetchImpl: respond(401, { error_code: "bad_jwt" }) }),
    ).resolves.toBeNull();
    await expect(isSessionAlive("tok", { ...base, fetchImpl: respond(500) })).resolves.toBeNull();
    const down = vi.fn(async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(isSessionAlive("tok", { ...base, fetchImpl: down })).resolves.toBeNull();
    await expect(
      isSessionAlive("tok", { fetchImpl: respond(200), url: "", apiKey: "" }),
    ).resolves.toBeNull();
  });

  it("caches the answer for 1 minute per token", async () => {
    const fetchImpl = respond(200);
    await isSessionAlive("tok", { ...base, fetchImpl, now: 0 });
    await isSessionAlive("tok", { ...base, fetchImpl, now: 59_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await isSessionAlive("tok", { ...base, fetchImpl, now: 61_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not cache an unknown answer", async () => {
    const fetchImpl = respond(500);
    await isSessionAlive("tok", { ...base, fetchImpl, now: 0 });
    await isSessionAlive("tok", { ...base, fetchImpl, now: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("recognizes the error sent to the browser", () => {
    expect(isSessionRevokedError(new Error(`${SESSION_REVOKED_ERROR}: x`))).toBe(true);
    expect(isSessionRevokedError(new Error("outro"))).toBe(false);
  });
});
