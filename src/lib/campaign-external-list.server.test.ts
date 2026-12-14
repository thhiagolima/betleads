import { describe, expect, it } from "vitest";
import {
  buildExternalListTargets,
  listNamesByPhone,
  normalizeListNameFallback,
} from "./campaign-external-list.server";
import type { ExternalListResolution } from "./campaign-recipients.server";

type Row = Record<string, unknown>;
const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const pid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function fakeDb(tables: Record<string, Row[]>) {
  const reads: Array<{ table: string; ids: unknown[] }> = [];
  return {
    reads,
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      const builder: any = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          filters.push((row) => row[column] === value);
          return builder;
        },
        in: (column: string, values: unknown[]) => {
          reads.push({ table, ids: values });
          filters.push((row) => values.includes(row[column]));
          return builder;
        },
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve({
            data: (tables[table] ?? []).filter((row) => filters.every((f) => f(row))),
            error: null,
          }).then(resolve, reject),
      };
      return builder;
    },
  };
}

const resolution: ExternalListResolution = {
  phones: ["+5511988880001", "+5511988880002", "+5511988880003", "+5511988880004"],
  players: new Map([
    ["+5511988880002", pid(2)],
    ["+5511988880003", pid(3)],
  ]),
  unresolved: [],
  duplicates: 0,
};

describe("buildExternalListTargets", () => {
  it("names each recipient: list, then cadastro (same house only), then fallback", async () => {
    const db = fakeDb({
      players: [
        { id: pid(2), tenant_id: TENANT, nome: "BETO REIS" },
        { id: pid(3), tenant_id: OTHER, nome: "Outra Casa" },
      ],
    });
    const targets = await buildExternalListTargets(db, TENANT, resolution, {
      content: "Oi {primeiro_nome}! {link}",
      listNames: listNamesByPhone([
        { phone: "11988880001", name: "ANA LIMA" },
        { phone: "+5511988880002", name: "3821aidwka" },
      ]),
      fallback: "  ",
    });
    expect(targets).toEqual([
      {
        phone: "+5511988880001",
        playerId: null,
        external: true,
        firstName: "Ana",
        fullName: "Ana Lima",
      },
      {
        phone: "+5511988880002",
        playerId: pid(2),
        external: true,
        firstName: "Beto",
        fullName: "Beto Reis",
      },
      {
        phone: "+5511988880003",
        playerId: pid(3),
        external: true,
        firstName: "tudo bem",
        fullName: "tudo bem",
      },
      {
        phone: "+5511988880004",
        playerId: null,
        external: true,
        firstName: "tudo bem",
        fullName: "tudo bem",
      },
    ]);
    // Only players without a usable list name are looked up.
    expect(db.reads).toEqual([{ table: "players", ids: [pid(2), pid(3)] }]);
  });

  it("stores no names and reads nothing when the text does not use them", async () => {
    const db = fakeDb({});
    const targets = await buildExternalListTargets(db, TENANT, resolution, {
      content: "Cadastre-se: {link}",
      listNames: listNamesByPhone([{ phone: "11988880001", name: "Ana" }]),
    });
    expect(targets.every((t) => !("firstName" in t))).toBe(true);
    expect(db.reads).toEqual([]);
  });
});

describe("normalizeListNameFallback", () => {
  it("trims, caps the length and falls back to the default", () => {
    expect(normalizeListNameFallback("  amigo  ")).toBe("amigo");
    expect(normalizeListNameFallback("")).toBe("tudo bem");
    expect(normalizeListNameFallback(null)).toBe("tudo bem");
    expect(normalizeListNameFallback("x".repeat(50))).toHaveLength(30);
  });
});
