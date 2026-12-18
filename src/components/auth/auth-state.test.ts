import { describe, expect, it } from "vitest";
import type { Session } from "@supabase/supabase-js";
import {
  aalFromAccessToken,
  decideGate,
  needsRoleLookup,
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

describe("decideGate", () => {
  it("asks the code when there is a verified factor and the session is aal1", () => {
    const s = session({ factors: [{ id: "f1", status: "verified" }] });
    expect(decideGate({ session: s, mfaRequired: null })).toBe("mfa-challenge");
    expect(verifiedTotpFactorId(s)).toBe("f1");
  });

  it("goes to the app once the session is aal2", () => {
    const s = session({ aal: "aal2", factors: [{ id: "f1", status: "verified" }] });
    expect(decideGate({ session: s, mfaRequired: true })).toBe("authed");
  });

  it("ignores abandoned (unverified) factors", () => {
    const s = session({ factors: [{ id: "f0", status: "unverified" }] });
    expect(verifiedTotpFactorId(s)).toBeNull();
    expect(decideGate({ session: s, mfaRequired: false })).toBe("authed");
    expect(decideGate({ session: s, mfaRequired: true })).toBe("mfa-enroll");
  });

  it("forces enrollment only for required roles", () => {
    expect(decideGate({ session: session({}), mfaRequired: true })).toBe("mfa-enroll");
    expect(decideGate({ session: session({}), mfaRequired: false })).toBe("authed");
  });

  it("changes the initial password before any 2FA step", () => {
    const s = session({
      meta: { force_password_change: true },
      factors: [{ id: "f1", status: "verified" }],
    });
    expect(decideGate({ session: s, mfaRequired: true })).toBe("force-password-change");
    expect(needsRoleLookup(s)).toBe(false);
  });

  it("never asks a demo login for password change or 2FA", () => {
    const s = session({
      meta: { is_demo_user: true, force_password_change: true },
      factors: [{ id: "f1", status: "verified" }],
    });
    expect(decideGate({ session: s, mfaRequired: true })).toBe("authed");
    expect(needsRoleLookup(s)).toBe(false);
  });

  it("a refreshed token still in aal1 does not reach the app", () => {
    const refreshed = session({ aal: "aal1", factors: [{ id: "f1", status: "verified" }] });
    expect(decideGate({ session: refreshed, mfaRequired: false })).toBe("mfa-challenge");
  });
});

describe("needsRoleLookup", () => {
  it("only when there is no factor and the session is not aal2", () => {
    expect(needsRoleLookup(session({}))).toBe(true);
    expect(needsRoleLookup(session({ aal: "aal2" }))).toBe(false);
    expect(needsRoleLookup(session({ factors: [{ id: "f1", status: "verified" }] }))).toBe(false);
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
