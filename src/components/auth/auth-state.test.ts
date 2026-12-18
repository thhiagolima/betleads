import { describe, expect, it } from "vitest";
import type { Session } from "@supabase/supabase-js";
import {
  aalFromAccessToken,
  decideGate,
  sessionCacheKey,
  verifiedTotpFactorId,
} from "./auth-state";

function jwt(claims: Record<string, unknown>) {
  const b64 = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `header.${b64}.signature`;
}

function session(opts: {
  aal?: "aal1" | "aal2";
  factors?: Array<{ id: string; status: "verified" | "unverified"; factor_type?: string }>;
  meta?: Record<string, unknown>;
  userId?: string;
}): Session {
  return {
    access_token: jwt({ sub: opts.userId ?? "u1", aal: opts.aal ?? "aal1" }),
    user: {
      id: opts.userId ?? "u1",
      app_metadata: opts.meta ?? {},
      factors: (opts.factors ?? []).map((f) => ({
        factor_type: "totp",
        created_at: "",
        updated_at: "",
        ...f,
      })),
    },
  } as unknown as Session;
}

describe("aalFromAccessToken", () => {
  it("reads aal1/aal2 and tolerates garbage", () => {
    expect(aalFromAccessToken(jwt({ aal: "aal2" }))).toBe("aal2");
    expect(aalFromAccessToken(jwt({ aal: "aal1" }))).toBe("aal1");
    expect(aalFromAccessToken(jwt({}))).toBeNull();
    expect(aalFromAccessToken("not-a-jwt")).toBeNull();
    expect(aalFromAccessToken("a.%%%.b")).toBeNull();
    expect(aalFromAccessToken(null)).toBeNull();
  });
});

describe("decideGate (2FA obrigatório para todos)", () => {
  it("asks the code when there is a verified factor and the session is aal1", () => {
    const s = session({ factors: [{ id: "f1", status: "verified" }] });
    expect(decideGate(s)).toBe("mfa-challenge");
    expect(verifiedTotpFactorId(s)).toBe("f1");
  });

  it("goes to the app once the session is aal2", () => {
    expect(decideGate(session({ aal: "aal2", factors: [{ id: "f1", status: "verified" }] }))).toBe(
      "authed",
    );
  });

  it("forces enrollment for anyone without a verified factor, any role", () => {
    expect(decideGate(session({}))).toBe("mfa-enroll");
    const abandoned = session({ factors: [{ id: "f0", status: "unverified" }] });
    expect(verifiedTotpFactorId(abandoned)).toBeNull();
    expect(decideGate(abandoned)).toBe("mfa-enroll");
  });

  it("changes the initial password before any 2FA step", () => {
    const s = session({
      meta: { force_password_change: true },
      factors: [{ id: "f1", status: "verified" }],
    });
    expect(decideGate(s)).toBe("force-password-change");
  });

  it("never asks a demo login for password change or 2FA", () => {
    const s = session({
      meta: { is_demo_user: true, force_password_change: true },
      factors: [{ id: "f1", status: "verified" }],
    });
    expect(decideGate(s)).toBe("authed");
    expect(decideGate(session({ meta: { is_demo_user: true } }))).toBe("authed");
  });

  it("a refreshed token still in aal1 does not reach the app", () => {
    const refreshed = session({ aal: "aal1", factors: [{ id: "f1", status: "verified" }] });
    expect(decideGate(refreshed)).toBe("mfa-challenge");
  });
});

describe("sessionCacheKey", () => {
  it("changes with the person or the level, not with each token refresh", () => {
    const a = session({ aal: "aal1" });
    const b = session({ aal: "aal1" });
    b.access_token = jwt({ sub: "u1", aal: "aal1", iat: 123 });
    expect(sessionCacheKey(a)).toBe(sessionCacheKey(b));
    expect(sessionCacheKey(session({ aal: "aal2" }))).not.toBe(sessionCacheKey(a));
    expect(sessionCacheKey(session({ userId: "u2" }))).not.toBe(sessionCacheKey(a));
    expect(sessionCacheKey(null)).toBeNull();
  });
});
