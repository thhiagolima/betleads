// Campaigns to an external list (e.g. leads of another house): phone numbers
// for SMS and voice, e-mail addresses for e-mail. The contacts are NOT saved
// as players: they live only in the campaign row (`sms_campaigns.recipients`,
// `email_campaigns.audience_filter.extra_emails`, the voice call rows), in the
// send logs and, for SMS, hashed in the tracked link dispatches. Pure and
// client-safe: used by the composer, the server functions and the campaign worker.
import { normalizeBrazilianPhone } from "./phone-normalization";

export type ParsedPhoneList = {
  /** Valid numbers, canonical `+55…`, first occurrence order, no duplicates. */
  phones: string[];
  /** Cells that carry digits but are not a valid Brazilian phone (sample kept short). */
  invalid: string[];
  invalidCount: number;
  duplicates: number;
};

const INVALID_SAMPLE = 20;

/**
 * Extracts phones from pasted text or a CSV/TXT/spreadsheet export. Cells are
 * split on line breaks and column separators (never on spaces, so
 * "(11) 98765-4321" stays one number). Cells without digits (headers, names)
 * are ignored; cells with digits that do not form a phone are counted invalid.
 */
export function parsePhoneList(text: string): ParsedPhoneList {
  const seen = new Set<string>();
  const phones: string[] = [];
  const invalid: string[] = [];
  let invalidCount = 0;
  let duplicates = 0;
  for (const rawCell of text.split(/[\r\n,;\t|]+/)) {
    const cell = rawCell
      .trim()
      .replace(/^"+|"+$/g, "")
      .trim();
    if (!/\d/.test(cell)) continue;
    const phone = normalizeBrazilianPhone(cell);
    if (!phone) {
      invalidCount++;
      if (invalid.length < INVALID_SAMPLE) invalid.push(cell.slice(0, 40));
      continue;
    }
    if (seen.has(phone)) {
      duplicates++;
      continue;
    }
    seen.add(phone);
    phones.push(phone);
  }
  return { phones, invalid, invalidCount, duplicates };
}

export type ParsedEmailList = {
  /** Valid addresses, lowercased, first occurrence order, no duplicates. */
  emails: string[];
  /** Cells with an "@" that are not a valid address (sample kept short). */
  invalid: string[];
  invalidCount: number;
  duplicates: number;
};

// Same shape zod's `.email()` accepts (server schema of `extraEmails`), so
// every address kept here passes the save validation.
const EMAIL_PATTERN =
  /^(?!\.)(?!.*\.\.)([a-z0-9_'+\-.]*)[a-z0-9_+-]@([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/;
const MAX_EMAIL_LENGTH = 255;

/**
 * Extracts e-mail addresses from pasted text or a CSV/TXT/spreadsheet export.
 * Cells are split on line breaks, column separators and spaces; quotes,
 * `<…>` and `mailto:` are stripped. Cells without "@" (headers, names) are
 * ignored; cells with "@" that are not a valid address are counted invalid.
 */
export function parseEmailList(text: string): ParsedEmailList {
  const seen = new Set<string>();
  const emails: string[] = [];
  const invalid: string[] = [];
  let invalidCount = 0;
  let duplicates = 0;
  for (const rawCell of text.split(/[\s,;|]+/)) {
    const cell = rawCell
      .replace(/^["'<]+|["'>]+$/g, "")
      .replace(/^mailto:/i, "")
      .trim()
      .toLowerCase();
    if (!cell.includes("@")) continue;
    if (cell.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(cell)) {
      invalidCount++;
      if (invalid.length < INVALID_SAMPLE) invalid.push(cell.slice(0, 40));
      continue;
    }
    if (seen.has(cell)) {
      duplicates++;
      continue;
    }
    seen.add(cell);
    emails.push(cell);
  }
  return { emails, invalid, invalidCount, duplicates };
}

/** `{link}` and every `{link_*}` come from the house config, not from a player. */
function isHouseLinkVariable(key: string) {
  return key === "link" || key.startsWith("link_");
}

/** Name variables an SMS list fills per recipient (list name, cadastro or the fallback text). */
export const LIST_NAME_VARIABLES = ["primeiro_nome", "nome"] as const;

/** Text used for `{primeiro_nome}`/`{nome}` when a recipient has no usable name. */
export const DEFAULT_LIST_NAME_FALLBACK = "tudo bem";
export const LIST_NAME_FALLBACK_MAX = 30;

function variableKeys(content: string): string[] {
  return [...new Set([...content.matchAll(/\{\{?([a-zA-Z0-9_]+)\}?\}/g)].map((m) => m[1]))];
}

/**
 * Variables an external-list message cannot use. There may be no player behind
 * the number, so `{saldo}`… would go out empty or literal; only the house links
 * are always available. With `allowNames` (SMS), `{primeiro_nome}` and `{nome}`
 * are accepted too: each recipient gets the name from the list, the cadastro
 * or the fallback text.
 */
export function externalListBlockedVariables(
  content: string,
  options: { allowNames?: boolean } = {},
): string[] {
  return variableKeys(content).filter(
    (key) =>
      !isHouseLinkVariable(key) &&
      !(options.allowNames && (LIST_NAME_VARIABLES as readonly string[]).includes(key)),
  );
}

export function externalListVariablesError(
  blocked: readonly string[],
  options: { allowNames?: boolean } = {},
): string {
  const list = blocked.map((key) => `{${key}}`).join(", ");
  return options.allowNames
    ? `Campanhas para lista de números aceitam só {primeiro_nome}, {nome} e links (${list} não). Tire essas variáveis do texto.`
    : `Campanhas para lista de números não aceitam variáveis de jogador (${list}). Use apenas texto e links.`;
}

/** True when the message uses `{primeiro_nome}` or `{nome}`. */
export function usesListNameVariables(content: string): boolean {
  return variableKeys(content).some((key) =>
    (LIST_NAME_VARIABLES as readonly string[]).includes(key),
  );
}

const NAME_CONNECTORS = new Set(["da", "das", "de", "di", "do", "dos", "du", "e"]);
const NAME_TOKEN = /^[\p{L}][\p{L}'’-]*$/u;
const MAX_FIRST_NAME = 20;
const MAX_FULL_NAME = 60;

function titleCase(token: string, index: number): string {
  const lower = token.toLocaleLowerCase("pt-BR");
  if (index > 0 && NAME_CONNECTORS.has(lower)) return lower;
  return lower
    .split(/([-'’])/)
    .map((part) =>
      /^[-'’]$/.test(part) ? part : part.charAt(0).toLocaleUpperCase("pt-BR") + part.slice(1),
    )
    .join("");
}

/**
 * A person's name as it goes in the SMS, or null when the value is not a
 * name. Rejects anything with a digit or "@" (CPF, phone, login like
 * "3821aidwka", e-mail), a first word that is not letters only or has a single
 * letter. Fixes the case ("ABADIA DA COSTA" -> "Abadia da Costa").
 */
export function cleanListName(
  raw: string | null | undefined,
): { first: string; full: string } | null {
  const text = String(raw ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || /[\d@_]/.test(text)) return null;
  const tokens = text.split(" ");
  if (!NAME_TOKEN.test(tokens[0]) || tokens[0].length < 2) return null;
  const words: string[] = [];
  for (const token of tokens) {
    if (!NAME_TOKEN.test(token)) break;
    words.push(titleCase(token, words.length));
  }
  const first = words[0];
  if (first.length > MAX_FIRST_NAME) return null;
  let full = words.join(" ");
  if (full.length > MAX_FULL_NAME) full = first;
  return { first, full };
}

/**
 * Name of one list recipient, in the order decided for lists: the list's own
 * name, then the player's cadastro, then the fallback text.
 */
export function resolveListRecipientName(
  listName: string | null | undefined,
  playerName: string | null | undefined,
  fallback: string,
): { first: string; full: string } {
  return (
    cleanListName(listName) ?? cleanListName(playerName) ?? { first: fallback, full: fallback }
  );
}

/**
 * Stable recipient key for a tracked link sent to an external number
 * (`link_dispatches.recipient_hash`). When that number later registers in the
 * house, the registration webhook recomputes it from the new player's phone and
 * binds the dispatch to the player, so the usual click attribution applies.
 */
export async function externalRecipientHash(tenantId: string, e164: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`sms-external|${tenantId}|${e164}`),
  );
  return `ext:${Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}
