import { describe, expect, it } from "vitest";
import {
  bearerToken,
  claimsSatisfyMfa,
  decodeJwtClaims,
  isMfaRequiredError,
  MFA_REQUIRED_ERROR,
  serverFnMfaDecision,
} from "./mfa-guard";

function bearer(claims: Record<string, unknown>) {
  return `Bearer h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

describe("serverFnMfaDecision", () => {
  it("denies an aal1 token on any protected server function", () => {
    expect(
      serverFnMfaDecision({
        authorization: bearer({ sub: "u", aal: "aal1" }),
        fnName: "adminListUsers",
      }),
    ).toBe("deny");
    expect(
      serverFnMfaDecision({
        authorization: bearer({ sub: "u", aal: "aal1" }),
        fnName: "createMyApiKey",
      }),
    ).toBe("deny");
  });

  it("allows aal2", () => {
    expect(
      serverFnMfaDecision({ authorization: bearer({ sub: "u", aal: "aal2" }), fnName: "x" }),
    ).toBe("allow");
  });

  it("allows demo logins without the code", () => {
    expect(
      serverFnMfaDecision({
        authorization: bearer({ sub: "u", aal: "aal1", app_metadata: { is_demo_user: true } }),
        fnName: "x",
      }),
    ).toBe("allow");
  });

  it("denies a token with no aal or an unreadable token", () => {
    expect(serverFnMfaDecision({ authorization: bearer({ sub: "u" }), fnName: "x" })).toBe("deny");
    expect(serverFnMfaDecision({ authorization: "Bearer lixo", fnName: "x" })).toBe("deny");
  });

  it("lets the initial password change and the public functions through in aal1", () => {
    const aal1 = bearer({ sub: "u", aal: "aal1" });
    for (const fnName of [
      "changeInitialPassword",
      "getMcpEnabled",
      "lookupUnsubscribe",
      "confirmUnsubscribe",
    ]) {
      expect(serverFnMfaDecision({ authorization: aal1, fnName })).toBe("allow");
    }
  });

  it("leaves calls without a bearer to requireSupabaseAuth", () => {
    expect(serverFnMfaDecision({ authorization: null, fnName: "x" })).toBe("allow");
    expect(serverFnMfaDecision({ authorization: "Basic abc", fnName: "x" })).toBe("allow");
  });
});

describe("helpers", () => {
  it("decodes claims and checks the level", () => {
    expect(decodeJwtClaims("a.b")).toBeNull();
    expect(claimsSatisfyMfa(null)).toBe(false);
    expect(claimsSatisfyMfa({ aal: "aal2" })).toBe(true);
    expect(isMfaRequiredError(new Error(`${MFA_REQUIRED_ERROR}: x`))).toBe(true);
    expect(isMfaRequiredError(new Error("outra coisa"))).toBe(false);
  });
});

describe("bearerToken", () => {
  it("extracts the token only from a Bearer header", () => {
    expect(bearerToken("Bearer abc")).toBe("abc");
    expect(bearerToken("Bearer ")).toBeNull();
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken(null)).toBeNull();
  });
});
