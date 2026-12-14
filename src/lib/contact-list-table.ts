// Phone list file read as a table (one contact per row): which column is the
// phone and which is the name. Unlike `parsePhoneList`, a cell is used only
// from the chosen column, so a name like "(61) 99173-0997" is never mistaken
// for a recipient. Pure and client-safe: used by the composer and its tests.
import { normalizeBrazilianPhone } from "./phone-normalization";

export type ContactTable = {
  /** Every non-empty row, cells trimmed and unquoted (the header row included). */
  rows: string[][];
  columnCount: number;
};

export type ContactColumnMapping = {
  /** Index of the phone column (required). */
  phone: number | null;
  /** Index of the name column; null = the list has no names. */
  name: number | null;
  /** The first row holds the column titles and is not a contact. */
  hasHeader: boolean;
};

export type ListContact = { phone: string; name: string | null };

export type ParsedContactList = {
  /** Valid numbers (canonical `+55…`), first occurrence order, no duplicates. */
  contacts: ListContact[];
  /** Phone cells that are not a valid Brazilian mobile (sample kept short). */
  invalid: string[];
  invalidCount: number;
  duplicates: number;
  /** Rows with the phone cell empty. */
  missingPhone: number;
};

const DELIMITERS = [";", ",", "\t", "|"] as const;
const INVALID_SAMPLE = 20;

const PHONE_HEADERS = [
  "telefone",
  "telefones",
  "tel",
  "fone",
  "celular",
  "cel",
  "phone",
  "mobile",
  "whatsapp",
  "whats",
  "numero",
  "número",
  "contato",
];
const NAME_HEADERS = [
  "primeiro_nome",
  "primeiro nome",
  "first_name",
  "firstname",
  "nome",
  "name",
  "nome completo",
  "nome_completo",
  "full_name",
  "cliente",
  "jogador",
];

function normalizeHeader(cell: string): string {
  return cell
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9_ ]/g, "")
    .trim();
}

const PHONE_HEADER_SET = new Set(PHONE_HEADERS.map(normalizeHeader));
const NAME_HEADER_ORDER = NAME_HEADERS.map(normalizeHeader);

/** Splits one line on `delimiter`, honoring double quotes ("a;b" stays one cell). */
function splitLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (ch === delimiter && !quoted) {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/** The delimiter that splits the first lines into the same number (>1) of columns most often. */
function detectDelimiter(lines: string[]): string | null {
  const sample = lines.slice(0, 50);
  let best: { delimiter: string; score: number } | null = null;
  for (const delimiter of DELIMITERS) {
    const counts = sample.map((line) => splitLine(line, delimiter).length);
    const multi = counts.filter((n) => n > 1);
    if (multi.length === 0) continue;
    const freq = new Map<number, number>();
    for (const n of multi) freq.set(n, (freq.get(n) ?? 0) + 1);
    const score = Math.max(...freq.values());
    if (!best || score > best.score) best = { delimiter, score };
  }
  return best?.delimiter ?? null;
}

export function parseContactTable(text: string): ContactTable {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r\n|\r|\n/)
    .filter((line) => line.trim() !== "");
  const delimiter = detectDelimiter(lines);
  const rows = lines
    .map((line) => (delimiter ? splitLine(line, delimiter) : [line.trim()]))
    .map((cells) => cells.map((cell) => cell.replace(/^"+|"+$/g, "").trim()))
    .filter((cells) => cells.some((cell) => cell !== ""));
  return { rows, columnCount: rows.reduce((max, row) => Math.max(max, row.length), 0) };
}

function isPhoneCell(cell: string): boolean {
  return /\d/.test(cell) && normalizeBrazilianPhone(cell) !== null;
}

function isNameLikeCell(cell: string): boolean {
  return /\p{L}{2}/u.test(cell) && !/[\d@]/.test(cell);
}

/**
 * First guess of the columns: by the header titles when the first row has
 * them, otherwise by content (the column with most valid phones, then the one
 * with most name-like cells). The composer always shows it for confirmation.
 */
export function guessContactColumns(table: ContactTable): ContactColumnMapping {
  const { rows, columnCount } = table;
  if (rows.length === 0 || columnCount === 0) return { phone: null, name: null, hasHeader: false };
  const first = rows[0].map(normalizeHeader);
  const hasHeader =
    !rows[0].some(isPhoneCell) &&
    (first.some((cell) => PHONE_HEADER_SET.has(cell) || NAME_HEADER_ORDER.includes(cell)) ||
      rows.length > 1);
  let phone: number | null = null;
  let name: number | null = null;
  if (hasHeader) {
    const byHeader = first.findIndex((cell) => PHONE_HEADER_SET.has(cell));
    if (byHeader >= 0) phone = byHeader;
    for (const title of NAME_HEADER_ORDER) {
      const idx = first.indexOf(title);
      if (idx >= 0 && idx !== phone) {
        name = idx;
        break;
      }
    }
  }
  const body = rows.slice(hasHeader ? 1 : 0, (hasHeader ? 1 : 0) + 200);
  const score = (test: (cell: string) => boolean) =>
    Array.from({ length: columnCount }, (_, col) =>
      body.reduce((n, row) => n + (row[col] && test(row[col]) ? 1 : 0), 0),
    );
  if (phone === null) {
    const phones = score(isPhoneCell);
    const top = Math.max(...phones);
    if (top > 0) phone = phones.indexOf(top);
  }
  if (name === null && columnCount > 1) {
    const names = score(isNameLikeCell).map((n, col) => (col === phone ? -1 : n));
    const top = Math.max(...names);
    if (top > 0) name = names.indexOf(top);
  }
  return { phone, name, hasHeader };
}

/**
 * Contacts of the table with the chosen columns. A repeated number goes once;
 * when its first row had no name, a later row's name is kept.
 */
export function extractContacts(
  table: ContactTable,
  mapping: ContactColumnMapping,
): ParsedContactList {
  const out: ParsedContactList = {
    contacts: [],
    invalid: [],
    invalidCount: 0,
    duplicates: 0,
    missingPhone: 0,
  };
  if (mapping.phone === null) return out;
  const index = new Map<string, number>();
  for (const row of table.rows.slice(mapping.hasHeader ? 1 : 0)) {
    const cell = row[mapping.phone] ?? "";
    if (!/\d/.test(cell)) {
      out.missingPhone++;
      continue;
    }
    const phone = normalizeBrazilianPhone(cell);
    if (!phone) {
      out.invalidCount++;
      if (out.invalid.length < INVALID_SAMPLE) out.invalid.push(cell.slice(0, 40));
      continue;
    }
    const name = mapping.name === null ? null : (row[mapping.name] ?? "").slice(0, 120) || null;
    const seen = index.get(phone);
    if (seen !== undefined) {
      out.duplicates++;
      if (!out.contacts[seen].name && name) out.contacts[seen] = { phone, name };
      continue;
    }
    index.set(phone, out.contacts.length);
    out.contacts.push({ phone, name });
  }
  return out;
}

/** Label of a column in the mapping dialog: its title, or "Coluna N" without header. */
export function contactColumnLabel(table: ContactTable, hasHeader: boolean, col: number): string {
  const title = hasHeader ? (table.rows[0]?.[col] ?? "").trim() : "";
  return title ? title.slice(0, 40) : `Coluna ${col + 1}`;
}

/** Example file offered for download next to the upload button. */
export const CONTACT_LIST_TEMPLATE_CSV =
  "\uFEFFtelefone;nome\n+5511987654321;Maria Souza\n(21) 99876-5432;João\n31988887777;\n";
export const CONTACT_LIST_TEMPLATE_FILENAME = "modelo-lista-numeros.csv";
