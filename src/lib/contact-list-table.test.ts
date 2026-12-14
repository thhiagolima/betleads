import { describe, expect, it } from "vitest";
import {
  CONTACT_LIST_TEMPLATE_CSV,
  contactColumnLabel,
  extractContacts,
  guessContactColumns,
  parseContactTable,
} from "./contact-list-table";

describe("parseContactTable", () => {
  it("splits on the delimiter the file uses, honoring quotes and the BOM", () => {
    const t = parseContactTable('\uFEFFnome;telefone\r\n"Silva; Ana";(11) 98765-4321\n\n');
    expect(t.rows).toEqual([
      ["nome", "telefone"],
      ["Silva; Ana", "(11) 98765-4321"],
    ]);
    expect(t.columnCount).toBe(2);
  });

  it("keeps a one-column list as one cell per line", () => {
    expect(parseContactTable("11987654321\n21998765432").rows).toEqual([
      ["11987654321"],
      ["21998765432"],
    ]);
  });
});

describe("guessContactColumns", () => {
  it("uses the header titles, in any order and accents", () => {
    const t = parseContactTable("Nome Completo;Celular\nAna;11987654321");
    expect(guessContactColumns(t)).toEqual({ phone: 1, name: 0, hasHeader: true });
  });

  it("finds the columns by content without a header", () => {
    const t = parseContactTable("Ana Lima,11987654321\nBeto,21998765432");
    expect(guessContactColumns(t)).toEqual({ phone: 1, name: 0, hasHeader: false });
  });

  it("does not take a name column that holds phones as the phone column", () => {
    // Real row of a house export: the name field holds a phone.
    const t = parseContactTable(
      "nome;telefone\n(61) 99173-0997;+5561991730997\nAna;+5511987654321",
    );
    expect(guessContactColumns(t)).toEqual({ phone: 1, name: 0, hasHeader: true });
  });

  it("reads the downloadable template", () => {
    const t = parseContactTable(CONTACT_LIST_TEMPLATE_CSV);
    expect(guessContactColumns(t)).toEqual({ phone: 0, name: 1, hasHeader: true });
    expect(contactColumnLabel(t, true, 1)).toBe("nome");
    expect(contactColumnLabel(t, false, 1)).toBe("Coluna 2");
  });
});

describe("extractContacts", () => {
  it("only reads the phone column, so a phone in the name never becomes a recipient", () => {
    const t = parseContactTable(
      "nome;telefone\n(61) 99173-0997;+5561991730997\nSem telefone;\nAna;123\nAna;+5511987654321",
    );
    const r = extractContacts(t, { phone: 1, name: 0, hasHeader: true });
    expect(r.contacts).toEqual([
      { phone: "+5561991730997", name: "(61) 99173-0997" },
      { phone: "+5511987654321", name: "Ana" },
    ]);
    expect(r.missingPhone).toBe(1);
    expect(r.invalidCount).toBe(1);
    expect(r.invalid).toEqual(["123"]);
  });

  it("sends a repeated number once and keeps a later name when the first had none", () => {
    const t = parseContactTable("11987654321;\n(11) 98765-4321;Ana\n11987654321;Beto");
    const r = extractContacts(t, { phone: 0, name: 1, hasHeader: false });
    expect(r.contacts).toEqual([{ phone: "+5511987654321", name: "Ana" }]);
    expect(r.duplicates).toBe(2);
  });

  it("without a name column every contact has no name", () => {
    const t = parseContactTable("telefone;nome\n11987654321;Ana");
    expect(extractContacts(t, { phone: 0, name: null, hasHeader: true }).contacts).toEqual([
      { phone: "+5511987654321", name: null },
    ]);
  });
});
