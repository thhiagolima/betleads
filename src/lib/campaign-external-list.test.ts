import { describe, expect, it } from "vitest";
import {
  cleanListName,
  externalListBlockedVariables,
  externalListVariablesError,
  externalRecipientHash,
  parseEmailList,
  parsePhoneList,
  resolveListRecipientName,
  usesListNameVariables,
} from "./campaign-external-list";

describe("parsePhoneList", () => {
  it("reads one-per-line, comma and semicolon lists in any Brazilian format", () => {
    const r = parsePhoneList("(11) 98765-4321\n+55 21 99876 5432, 5531988887777;11 3333-4444\r\n");
    expect(r.phones).toEqual([
      "+5511987654321",
      "+5521998765432",
      "+5531988887777",
      "+551133334444",
    ]);
    expect(r.invalidCount).toBe(0);
  });

  it("ignores header and name cells, counts invalid numbers and duplicates", () => {
    const r = parsePhoneList(
      'nome;telefone\n"Ana";"11987654321"\nBeto;123\nCarla;(11) 98765-4321\nDani;0011987654321',
    );
    expect(r.phones).toEqual(["+5511987654321"]);
    expect(r.duplicates).toBe(1);
    expect(r.invalidCount).toBe(2);
    expect(r.invalid).toEqual(["123", "0011987654321"]);
  });

  it("reads a spreadsheet exported as semicolon CSV with tabs and pipes", () => {
    const r = parsePhoneList("11987654321\t21998765432|31988887777");
    expect(r.phones).toHaveLength(3);
  });
});

describe("parseEmailList", () => {
  it("reads one-per-line, comma, semicolon and space separated lists", () => {
    const r = parseEmailList(
      "ana@exemplo.com\nBeto@Exemplo.com.br, carla@x.io;dani@y.com eva@z.net\r\n",
    );
    expect(r.emails).toEqual([
      "ana@exemplo.com",
      "beto@exemplo.com.br",
      "carla@x.io",
      "dani@y.com",
      "eva@z.net",
    ]);
    expect(r.invalidCount).toBe(0);
  });

  it("strips quotes, angle brackets and mailto:", () => {
    const r = parseEmailList('"ana@exemplo.com";<beto@exemplo.com>\nmailto:carla@exemplo.com');
    expect(r.emails).toEqual(["ana@exemplo.com", "beto@exemplo.com", "carla@exemplo.com"]);
  });

  it("ignores header and name cells, counts invalid addresses and duplicates", () => {
    const r = parseEmailList(
      "nome;email\nAna;ana@exemplo.com\nBeto;beto@\nCarla;ANA@exemplo.com\nDani;dani@@x.com\nEva;eva..x@y.com",
    );
    expect(r.emails).toEqual(["ana@exemplo.com"]);
    expect(r.duplicates).toBe(1);
    expect(r.invalidCount).toBe(3);
    expect(r.invalid).toEqual(["beto@", "dani@@x.com", "eva..x@y.com"]);
  });

  it("reads tabs and pipes and rejects addresses longer than 255 characters", () => {
    const long = `${"a".repeat(250)}@x.com`;
    const r = parseEmailList(`ana@x.com\tbeto@y.com|${long}`);
    expect(r.emails).toEqual(["ana@x.com", "beto@y.com"]);
    expect(r.invalidCount).toBe(1);
  });
});

describe("externalListBlockedVariables", () => {
  it("accepts only house links", () => {
    expect(
      externalListBlockedVariables("Cadastre-se: {link} ou {link_login} {link_promo}"),
    ).toEqual([]);
  });

  it("blocks player variables, once each", () => {
    const blocked = externalListBlockedVariables(
      "Oi {primeiro_nome}, saldo {saldo}. {primeiro_nome}",
    );
    expect(blocked).toEqual(["primeiro_nome", "saldo"]);
    expect(externalListVariablesError(blocked)).toContain("{primeiro_nome}, {saldo}");
  });
});

describe("externalRecipientHash", () => {
  it("is stable per tenant and phone and differs across tenants", async () => {
    const a = await externalRecipientHash("t1", "+5511987654321");
    expect(a).toBe(await externalRecipientHash("t1", "+5511987654321"));
    expect(a).not.toBe(await externalRecipientHash("t2", "+5511987654321"));
    expect(a).toMatch(/^ext:[0-9a-f]{64}$/);
  });
});

describe("externalListBlockedVariables with names allowed (SMS)", () => {
  it("accepts {primeiro_nome} and {nome} and still blocks other player variables", () => {
    const content = "Oi {primeiro_nome} ({nome}), saldo {saldo}: {link}";
    expect(externalListBlockedVariables(content, { allowNames: true })).toEqual(["saldo"]);
    expect(externalListVariablesError(["saldo"], { allowNames: true })).toContain(
      "aceitam só {primeiro_nome}, {nome} e links ({saldo} não)",
    );
  });

  it("reads {{primeiro_nome}} like {primeiro_nome}", () => {
    expect(usesListNameVariables("Oi {{primeiro_nome}}")).toBe(true);
    expect(usesListNameVariables("Cadastre-se: {link}")).toBe(false);
  });
});

describe("cleanListName", () => {
  it("fixes the case and keeps the connectors in lower case", () => {
    expect(cleanListName("ABADIA VITORIA DA COSTA")).toEqual({
      first: "Abadia",
      full: "Abadia Vitoria da Costa",
    });
    expect(cleanListName("  joão   d'ávila-souza ")).toEqual({
      first: "João",
      full: "João D'Ávila-Souza",
    });
  });

  it("rejects values that are not a name", () => {
    for (const raw of [
      "3821aidwka",
      "026.605.858-75",
      "(61) 99173-0997",
      "62993605065 Vinicius",
      "ana@x.com",
      "user_123",
      "A",
      "",
      null,
    ])
      expect(cleanListName(raw)).toBeNull();
  });

  it("stops the full name at the first word that is not letters", () => {
    expect(cleanListName("Maria (VIP) Souza")).toEqual({ first: "Maria", full: "Maria" });
  });
});

describe("resolveListRecipientName", () => {
  it("prefers the list, then the cadastro, then the fallback", () => {
    expect(resolveListRecipientName("ANA LIMA", "Beto", "tudo bem").first).toBe("Ana");
    expect(resolveListRecipientName("3821aidwka", "BETO REIS", "tudo bem")).toEqual({
      first: "Beto",
      full: "Beto Reis",
    });
    expect(resolveListRecipientName(null, "123", "tudo bem")).toEqual({
      first: "tudo bem",
      full: "tudo bem",
    });
  });
});
