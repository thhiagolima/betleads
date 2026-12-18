import { describe, expect, it } from "vitest";
import { formatTotpSecret, maskEmail, mfaErrorMessage, mfaRequiredForRoles } from "./mfa-policy";

describe("mfaRequiredForRoles (F1)", () => {
  it("requires only super admin for now", () => {
    expect(mfaRequiredForRoles(["super_admin"])).toBe(true);
    expect(mfaRequiredForRoles(["admin", "super_admin"])).toBe(true);
    for (const role of ["admin", "gestor", "member", "expert", "owner"]) {
      expect(mfaRequiredForRoles([role])).toBe(false);
    }
    expect(mfaRequiredForRoles([])).toBe(false);
  });
});

describe("mfaErrorMessage", () => {
  it("translates a wrong code and hints the phone clock from the 3rd failure", () => {
    const err = new Error("Invalid TOTP code entered");
    expect(mfaErrorMessage(err, 1)).toMatch(/^Código incorreto/);
    expect(mfaErrorMessage(err, 3)).toMatch(/horário do seu celular/);
  });

  it("translates expired challenge, rate limit and network", () => {
    expect(
      mfaErrorMessage(new Error("Challenge has expired, verify against another challenge")),
    ).toMatch(/tempo para digitar acabou/);
    expect(mfaErrorMessage(new Error("Request rate limit reached"))).toMatch(/Muitas tentativas/);
    expect(mfaErrorMessage(new Error("Failed to fetch"))).toMatch(/Sem conexão/);
  });
});

describe("formatTotpSecret", () => {
  it("groups the key in blocks of 4", () => {
    expect(formatTotpSecret("ABCDEFGHIJKLMNOP")).toBe("ABCD EFGH IJKL MNOP");
    expect(formatTotpSecret("ABCD EF")).toBe("ABCD EF");
  });
});

describe("maskEmail", () => {
  it("keeps the first letter and the domain", () => {
    expect(maskEmail("carol@casa.com")).toBe("c•••@casa.com");
    expect(maskEmail(null)).toBeNull();
  });
});
