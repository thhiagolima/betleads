// Targets of an SMS campaign to an external list, with the name each
// recipient gets in `{primeiro_nome}`/`{nome}` (decided once, at creation, and
// stored in `sms_campaigns.recipients`).
import {
  cleanListName,
  DEFAULT_LIST_NAME_FALLBACK,
  LIST_NAME_FALLBACK_MAX,
  resolveListRecipientName,
  usesListNameVariables,
} from "./campaign-external-list";
import { campaignPhoneKey } from "./campaign-recipients";
import {
  loadPlayerNames,
  type CampaignDb,
  type ExternalListResolution,
} from "./campaign-recipients.server";

export type ExternalListTarget = {
  phone: string;
  playerId: string | null;
  external: true;
  firstName?: string;
  fullName?: string;
};

/** Fallback text as typed in the composer; blank -> the default. */
export function normalizeListNameFallback(raw: string | null | undefined): string {
  const text = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LIST_NAME_FALLBACK_MAX);
  return text || DEFAULT_LIST_NAME_FALLBACK;
}

/** List names by canonical phone (the first non-empty name of a phone wins). */
export function listNamesByPhone(
  contacts: ReadonlyArray<{ phone: string; name?: string | null }>,
): Map<string, string> {
  const names = new Map<string, string>();
  for (const c of contacts) {
    const phone = campaignPhoneKey(c.phone);
    const name = c.name?.trim();
    if (phone && name && !names.has(phone)) names.set(phone, name);
  }
  return names;
}

/**
 * One target per sendable number. A number of a player of the house goes
 * tied to that player. When the text uses a name variable, every target
 * carries its name: the list's, else the cadastro's, else `fallback`.
 */
export async function buildExternalListTargets(
  db: CampaignDb,
  tenantId: string,
  resolution: ExternalListResolution,
  options: { content: string; listNames?: Map<string, string>; fallback?: string | null },
): Promise<ExternalListTarget[]> {
  const base = resolution.phones.map((phone) => ({
    phone,
    playerId: resolution.players.get(phone) ?? null,
    external: true as const,
  }));
  if (!usesListNameVariables(options.content)) return base;
  const listNames = options.listNames ?? new Map<string, string>();
  const fallback = normalizeListNameFallback(options.fallback);
  const needCadastro = base
    .filter((t) => t.playerId && !cleanListName(listNames.get(t.phone)))
    .map((t) => t.playerId!);
  const playerNames = needCadastro.length
    ? await loadPlayerNames(db, tenantId, needCadastro)
    : new Map<string, string>();
  return base.map((t) => {
    const name = resolveListRecipientName(
      listNames.get(t.phone),
      t.playerId ? playerNames.get(t.playerId) : null,
      fallback,
    );
    return { ...t, firstName: name.first, fullName: name.full };
  });
}
