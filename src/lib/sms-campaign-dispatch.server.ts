// ENV-06/ENV-07 — one tick of a claimed SMS campaign.
//
// Free of module-level I/O: every side effect goes through `CampaignDispatchDeps`
// (wired to Supabase/sendSmsInternal in sms-dispatcher.server.ts), so the
// throughput, dedupe and cursor rules are unit-tested without a database.
import {
  campaignBatchSize,
  campaignBulkBatchSize,
  campaignConcurrency,
  campaignDeliveryKey,
  campaignTickQuota,
  isUnresolvedReason,
  parseUnresolvedRecipients,
  SMS_CAMPAIGN_DEFAULT_RATE,
  SMS_CAMPAIGN_MAX_PER_TICK,
  SMS_CAMPAIGN_TICK_SECONDS,
  type RecipientResolution,
  type UnresolvedReason,
  type UnresolvedRecipient,
} from "./campaign-recipients";

export type SmsCampaignRow = {
  id: string;
  tenant_id: string;
  name: string;
  content: string;
  route: string;
  recipients: unknown;
  total_count: number;
  sent_count: number;
  deduplicated_count: number;
  failed_count: number;
  scheduled_at: string;
  sent_cursor: number;
  last_error: string | null;
  rate_per_minute: number | null;
  track_links?: boolean | null;
  /** Shortener domain chosen for the campaign (validated again at send time). */
  short_domain_id?: string | null;
  locked_by?: string | null;
  unresolved_count?: number | null;
  /** Saved audience rule; when set, recipients are recalculated at dispatch time. */
  audience_criteria?: unknown;
  /** When the rule was materialized into `recipients` (once, on the first tick). */
  audience_resolved_at?: string | null;
  /** 'external_list': a pasted phone list, leads and players (see campaign-external-list.ts). */
  recipient_source?: string | null;
  unresolved_recipients?: unknown;
  /** Área do Expert: owner of the campaign (null = house). */
  expert_id?: string | null;
  /** Área do Expert: 'pendente' | 'aprovada' | 'recusada'; null = house / free mode. */
  approval_status?: string | null;
  /** Account chosen for the campaign (a house option); null = the house's default at send time. */
  provider_account_id?: string | null;
};

export type AudienceTarget = { phone: string; playerId: string | null };

export type CampaignTarget = {
  phone: string;
  playerId: string | null;
  /**
   * Number of an external list. Sent without a player, or tied to the player
   * of the house that owns the number (`playerId`); never re-resolved.
   */
  external?: boolean;
  /** Set once the recipient was classified as not sendable; it is skipped forever. */
  unresolvedReason?: UnresolvedReason | null;
  /**
   * Player the audience itself chose for this phone (dynamic selection
   * audience). Dispatch-time resolution validates it (same house, the
   * player's own phone, consent, control group) instead of re-resolving the
   * phone, which with a shared phone could pick another player.
   */
  claimedPlayerId?: string | null;
  /**
   * External list whose text uses `{primeiro_nome}`/`{nome}`: the name decided
   * when the campaign was created (list, cadastro or fallback text). Overrides
   * the player's own name variables.
   */
  firstName?: string;
  fullName?: string;
};

/** `{primeiro_nome}`/`{nome}` of a list recipient over its other variables (player or none). */
export function withListName(
  t: CampaignTarget,
  variables: Record<string, string> | null,
): Record<string, string> | null {
  if (!t.firstName) return variables;
  return { ...(variables ?? {}), primeiro_nome: t.firstName, nome: t.fullName ?? t.firstName };
}

export function isSendableTarget(t: CampaignTarget): boolean {
  return Boolean(t.playerId) || (t.external === true && !t.unresolvedReason);
}

/** (campaign, player) for players; (campaign, phone) for external numbers. */
export function targetDeliveryKey(campaignId: string, t: CampaignTarget): Promise<string> {
  return campaignDeliveryKey(campaignId, t.playerId ?? `phone:${t.phone}`);
}

export function parseCampaignTargets(raw: unknown): CampaignTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: CampaignTarget[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object" || typeof (r as { phone?: unknown }).phone !== "string")
      continue;
    const pid = (r as { playerId?: unknown }).playerId;
    const reason = (r as { unresolvedReason?: unknown }).unresolvedReason;
    const claimed = (r as { claimedPlayerId?: unknown }).claimedPlayerId;
    const firstName = (r as { firstName?: unknown }).firstName;
    const fullName = (r as { fullName?: unknown }).fullName;
    out.push({
      phone: (r as { phone: string }).phone,
      playerId: typeof pid === "string" && pid ? pid : null,
      ...((r as { external?: unknown }).external === true ? { external: true } : {}),
      ...(isUnresolvedReason(reason) ? { unresolvedReason: reason } : {}),
      ...(typeof claimed === "string" && claimed ? { claimedPlayerId: claimed } : {}),
      ...(typeof firstName === "string" && firstName ? { firstName } : {}),
      ...(typeof fullName === "string" && fullName ? { fullName } : {}),
    });
  }
  return out;
}

export type SendOutcome = {
  ok: boolean;
  /** sendSmsInternal found an accepted log for the same delivery key. */
  alreadySent?: boolean;
  /** ENV-10: possibly sent (timeout after the request left); counted as sent, never resent. */
  pendingConfirmation?: boolean;
  /** ENV-10: nothing reached the provider and resending later is safe. */
  retryable?: boolean;
  /** The provider refused the ACCOUNT (101/505, 401/402/403): retryable, never the lead's fault. */
  providerAccount?: boolean;
  /**
   * PG3 final fix I3: the HOUSE's wallet refused the reservation (errorKind
   * "insufficient_balance"). Nothing was sent nor charged; the tick stops
   * before this recipient and the campaign is paused until "Retomar".
   */
  insufficientBalance?: boolean;
  /**
   * Área do Expert: the EXPERT's monthly cap refused the reservation. Cut
   * like `insufficientBalance`, but pauses only this campaign with its own
   * reason and never the house's no-balance alert.
   */
  expertCap?: boolean;
  /** Área do Expert: the owner was deactivated meanwhile; the campaign is cancelled. */
  expertInactive?: boolean;
  /**
   * The SMS channel was turned off for the house (errorKind
   * "channel_disabled"): nothing sent nor charged; the campaign is cancelled.
   */
  channelDisabled?: boolean;
  /**
   * Conta própria (Task 11): the send found the house's own SMS account off
   * because the BetLeads revoked the grant (still linked, disabled_reason
   * 'revoked'). Nothing sent nor charged; cut like `insufficientBalance` and
   * the campaign pauses with SMS_CAMPAIGN_OWN_ACCOUNT_PAUSED_MESSAGE.
   */
  ownAccountPaused?: boolean;
  error?: string;
};

/** last_error of a campaign paused because the house ran out of balance. */
export const SMS_CAMPAIGN_NO_BALANCE_MESSAGE = "Saldo insuficiente";
/** last_error of an expert campaign paused at the expert's monthly cap. */
export const SMS_CAMPAIGN_EXPERT_CAP_MESSAGE = "Teto mensal do expert atingido";
/** last_error of an expert campaign whose owner was deactivated. */
export const SMS_CAMPAIGN_EXPERT_INACTIVE_MESSAGE =
  "O expert dono desta campanha foi desativado; nada será enviado.";
/** last_error of a campaign cancelled because the house's SMS channel was turned off. */
export const SMS_CAMPAIGN_CHANNEL_DISABLED_MESSAGE = "Canal SMS desabilitado para a casa.";
/** last_error of a campaign paused because the house's own SMS account was revoked (Task 11). */
export const SMS_CAMPAIGN_OWN_ACCOUNT_PAUSED_MESSAGE =
  "Conta própria do canal pausada pela BetLeads";

/** last_error of a campaign paused because its chosen sending account is no longer usable. */
export const SMS_CAMPAIGN_ACCOUNT_UNAVAILABLE_MESSAGE =
  "A conta de envio escolhida não está mais disponível para a casa. Cancele a campanha ou retome quando a conta voltar.";

/**
 * SMS provider circuit breaker, asked before every batch:
 *   closed -> normal batch; open -> the tick stops before the batch
 *   (stop_reason provider_unavailable, cursor untouched); probe -> a batch of
 *   ONE recipient (the half-open probe). open + accountUnavailable: the
 *   account chosen for the campaign can no longer be used (option removed,
 *   account disabled/without credentials) — the campaign is paused
 *   (stop_reason account_unavailable, cursor untouched) instead of failing
 *   every recipient.
 */
export type ProviderGateDecision =
  | { mode: "closed" }
  | { mode: "probe" }
  | { mode: "open"; message: string; accountUnavailable?: boolean };

export type CampaignSendItem = {
  target: CampaignTarget;
  deliveryKey: string;
  variables: Record<string, string> | null;
};

export type CampaignDispatchDeps = {
  now: () => number;
  resolveRecipients: (tenantId: string, inputs: CampaignTarget[]) => Promise<RecipientResolution>;
  /** Writes guarded by the campaign lock; false = lock lost / write failed (stop). */
  updateCampaign: (campaign: SmsCampaignRow, patch: Record<string, unknown>) => Promise<boolean>;
  persistUnresolved: (campaignId: string, unresolved: UnresolvedRecipient[]) => Promise<void>;
  /** Rate-limit integration point: returns how many sends may happen now (0..want). */
  acquireSendBudget: (tenantId: string, want: number) => Promise<number>;
  findAcceptedDeliveryKeys: (keys: string[]) => Promise<Set<string>>;
  loadPlayerVariables: (
    playerIds: string[],
    tenantId: string,
  ) => Promise<Map<string, Record<string, string>>>;
  send: (args: {
    campaign: SmsCampaignRow;
    target: CampaignTarget;
    deliveryKey: string;
    variables: Record<string, string> | null;
  }) => Promise<SendOutcome>;
  /**
   * ENV-10: sends the whole batch in one provider call per chunk (Short Brasil
   * bulk). Returns one outcome per item, in order. Throwing means nothing was
   * sent or charged: the batch is retried in a later tick (cursor not moved).
   * When absent, `send` is called per recipient.
   */
  sendBatch?: (args: {
    campaign: SmsCampaignRow;
    items: CampaignSendItem[];
  }) => Promise<SendOutcome[]>;
  /**
   * Infobip bulk: no tick quota, channel budget nor batch size. The whole
   * remaining audience goes to `sendBatch` in one batch (one request).
   */
  unthrottled?: boolean;
  /** SMS provider breaker; absent = always closed. */
  providerGate?: () => Promise<ProviderGateDecision>;
  /**
   * Conta própria (Task 9): upper bound of concurrent sends for this
   * campaign's account (a house-owned account's in-flight limit), so the pool
   * never trips its own limit. null/absent = no extra bound.
   */
  sendConcurrencyCap?: (campaign: SmsCampaignRow) => Promise<number | null>;
  /**
   * Recipients matching a saved audience right now (dynamic audiences): the
   * phone and, when the audience is a selection of players, the player it
   * chose (rule audiences only know phones: playerId null).
   */
  resolveAudienceTargets?: (tenantId: string, criteria: unknown) => Promise<AudienceTarget[]>;
  /** External lists: phones that registered as players meanwhile -> player id. */
  findRegisteredPlayers?: (tenantId: string, phones: string[]) => Promise<Map<string, string>>;
  /** SMS channel on for the house (tenant_channels); absent = always on. */
  channelEnabled?: (tenantId: string) => Promise<boolean>;
  /**
   * Conta própria (Task 11): the house's own SMS account is paused by a
   * revocation (ownAccountPausedByRevocation); absent = never paused.
   */
  ownAccountPaused?: (tenantId: string) => Promise<boolean>;
};

export type CampaignTickResult = {
  sent: number;
  deduplicated: number;
  failed: number;
  /** Recipients the cursor moved past in this tick (sendable + skipped). */
  advanced: number;
  /** "pausada": stopped for lack of house balance (or the expert's cap); resumed by hand. */
  status: "enviado" | "enviando" | "falhou" | "pausada" | "cancelada";
  stopReason:
    | "done"
    | "quota"
    | "deadline"
    | "budget"
    | "lock_lost"
    | "resolution_error"
    | "no_recipients"
    | "none_resolved"
    | "provider_unavailable"
    | "insufficient_balance"
    | "expert_cap"
    | "expert_inactive"
    | "channel_disabled"
    | "own_account_paused"
    | "account_unavailable";
  /** ENV-10: sends whose provider outcome is unknown (counted in `sent`). */
  pendingConfirmation?: number;
};

/** Consecutive empty budget grants (each after acquireSendBudget's own wait) before the tick stops. */
export const MAX_ZERO_GRANTS = 3;

type BatchItem =
  | { kind: "skip"; target: CampaignTarget }
  | { kind: "dup"; target: CampaignTarget; key: string }
  | { kind: "send"; target: CampaignTarget; key: string };

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

function unresolvedOf(targets: CampaignTarget[]): UnresolvedRecipient[] {
  const seen = new Set<string>();
  const out: UnresolvedRecipient[] = [];
  for (const t of targets) {
    if (!t.unresolvedReason) continue;
    const key = `${t.unresolvedReason}|${t.phone}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ phone: t.phone, reason: t.unresolvedReason });
  }
  return out;
}

/**
 * Processes one claimed campaign for one tick:
 * 1. resolves legacy phone-only recipients (unresolved ones are skipped and
 *    reported, never block the campaign; it fails only if none resolves);
 * 2. sends up to `rate_per_minute × tick` recipients within the run deadline,
 *    in batches; each send carries a stable (campaign, player) delivery key;
 * 3. persists the cursor and counters AFTER each batch was sent.
 */
/** Erro de público que não se resolve com nova tentativa (marcado por `permanentAudienceError`). */
function isPermanentAudienceError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { permanentAudienceError?: unknown }).permanentAudienceError === true
  );
}

export async function processSmsCampaignTick(
  c: SmsCampaignRow,
  deps: CampaignDispatchDeps,
  opts: { deadline: number; tickSeconds?: number },
): Promise<CampaignTickResult> {
  const result: CampaignTickResult = {
    sent: 0,
    deduplicated: 0,
    failed: 0,
    advanced: 0,
    status: "enviando",
    stopReason: "done",
  };

  // Channel turned off for the house: an 'enviando' campaign (Task 5 only
  // cancels agendada/pausada ones) stops here, before anything is resolved,
  // sent or charged. Re-enabling the channel never brings it back.
  if (deps.channelEnabled && !(await deps.channelEnabled(c.tenant_id))) {
    await deps.updateCampaign(c, {
      status: "cancelada",
      last_error: SMS_CAMPAIGN_CHANNEL_DISABLED_MESSAGE,
      locked_at: null,
      locked_by: null,
    });
    return { ...result, status: "cancelada", stopReason: "channel_disabled" };
  }

  // Conta própria (Task 11): the house's own SMS account was disabled by a
  // revocation and is still linked. Paused before anything is resolved, sent
  // or charged ("Retomar" brings it back once the BetLeads decided).
  if (deps.ownAccountPaused && (await deps.ownAccountPaused(c.tenant_id))) {
    await deps.updateCampaign(c, {
      status: "pausada",
      last_error: SMS_CAMPAIGN_OWN_ACCOUNT_PAUSED_MESSAGE,
      locked_at: null,
      locked_by: null,
    });
    return { ...result, status: "pausada", stopReason: "own_account_paused" };
  }

  // 0. Dynamic audience: the saved rule is recalculated once, before the first
  // send, so players who entered (or left) it since scheduling are included
  // (or excluded). The fresh phones then go through the normal resolution.
  if (
    c.audience_criteria &&
    !c.audience_resolved_at &&
    (c.sent_cursor ?? 0) === 0 &&
    deps.resolveAudienceTargets
  ) {
    let audience: AudienceTarget[];
    try {
      audience = await deps.resolveAudienceTargets(c.tenant_id, c.audience_criteria);
    } catch (error) {
      // Ex.: o público de seleção foi excluído depois do agendamento. Tentar de
      // novo não resolve: a campanha falha (fechado, nada é enviado).
      if (isPermanentAudienceError(error)) {
        await deps.updateCampaign(c, {
          status: "falhou",
          recipients: [],
          total_count: 0,
          audience_resolved_at: new Date(deps.now()).toISOString(),
          last_error: error instanceof Error ? error.message : String(error),
          locked_at: null,
          locked_by: null,
        });
        return { ...result, status: "falhou", stopReason: "no_recipients" };
      }
      await deps.updateCampaign(c, {
        status: "enviando",
        last_error: `Falha ao recalcular o público: ${error instanceof Error ? error.message : String(error)}`,
        locked_at: null,
        locked_by: null,
      });
      return { ...result, stopReason: "resolution_error" };
    }
    if (audience.length === 0) {
      await deps.updateCampaign(c, {
        status: "falhou",
        recipients: [],
        total_count: 0,
        audience_resolved_at: new Date(deps.now()).toISOString(),
        last_error: "Nenhum jogador se enquadrava no público no horário do envio.",
        locked_at: null,
        locked_by: null,
      });
      return { ...result, status: "falhou", stopReason: "no_recipients" };
    }
    // Not resolved yet (step 1 validates every target); the audience's own
    // player choice travels as the claim.
    const fresh: CampaignTarget[] = audience.map((t) => ({
      phone: t.phone,
      playerId: null,
      ...(t.playerId ? { claimedPlayerId: t.playerId } : {}),
    }));
    const resolvedAt = new Date(deps.now()).toISOString();
    const ok = await deps.updateCampaign(c, {
      recipients: fresh,
      total_count: fresh.length,
      audience_resolved_at: resolvedAt,
    });
    if (!ok) return { ...result, stopReason: "lock_lost" };
    c = { ...c, recipients: fresh, total_count: fresh.length, audience_resolved_at: resolvedAt };
  }

  const targets = parseCampaignTargets(c.recipients);
  if (targets.length === 0) {
    await deps.updateCampaign(c, {
      status: "falhou",
      last_error: "Sem destinatários",
      locked_at: null,
      locked_by: null,
    });
    return { ...result, status: "falhou", stopReason: "no_recipients" };
  }

  // 1. Dispatch-time resolution for campaigns that stored only phones.
  const pendingIdx = targets
    .map((t, i) => (!t.playerId && !t.unresolvedReason && !t.external ? i : -1))
    .filter((i) => i >= 0);
  if (pendingIdx.length > 0) {
    let resolution: RecipientResolution;
    try {
      // A claimed player (selection audience) is validated as the player of
      // that row; only phone-only rows are looked up by phone.
      resolution = await deps.resolveRecipients(
        c.tenant_id,
        pendingIdx.map((i) => ({ ...targets[i], playerId: targets[i].claimedPlayerId ?? null })),
      );
    } catch (error) {
      await deps.updateCampaign(c, {
        status: "enviando",
        last_error: `Falha ao resolver destinatários: ${error instanceof Error ? error.message : String(error)}`,
        locked_at: null,
        locked_by: null,
      });
      return { ...result, stopReason: "resolution_error" };
    }
    pendingIdx.forEach((targetIdx, k) => {
      const a = resolution.assignments[k];
      if (!a) return;
      targets[targetIdx] = a.playerId
        ? { phone: a.phone, playerId: a.playerId }
        : { phone: a.phone, playerId: null, unresolvedReason: a.reason };
    });
    const resolvedTotal = targets.filter((t) => t.playerId).length;
    const ok = await deps.updateCampaign(c, {
      recipients: targets,
      total_count: resolvedTotal,
    });
    if (!ok) return { ...result, stopReason: "lock_lost" };
    c = { ...c, total_count: resolvedTotal, recipients: targets };
    await deps.persistUnresolved(c.id, unresolvedOf(targets));
  }

  // 1b. External list: a number that registered as a player between the
  // creation and the first send is tied to that player (clicks and conversions
  // go to the player). Runs until the first recipient goes out, since the
  // delivery key follows the player; re-running it is harmless.
  const externalIdx = targets
    .map((t, i) => (t.external && !t.unresolvedReason && !t.playerId ? i : -1))
    .filter((i) => i >= 0);
  if (externalIdx.length > 0 && (c.sent_cursor ?? 0) === 0 && deps.findRegisteredPlayers) {
    let registered: Map<string, string>;
    try {
      registered = await deps.findRegisteredPlayers(
        c.tenant_id,
        externalIdx.map((i) => targets[i].phone),
      );
    } catch (error) {
      await deps.updateCampaign(c, {
        status: "enviando",
        last_error: `Falha ao verificar jogadores da lista: ${error instanceof Error ? error.message : String(error)}`,
        locked_at: null,
        locked_by: null,
      });
      return { ...result, stopReason: "resolution_error" };
    }
    const nowPlayers = externalIdx.filter((i) => registered.has(targets[i].phone));
    if (nowPlayers.length > 0) {
      for (const i of nowPlayers)
        targets[i] = { ...targets[i], playerId: registered.get(targets[i].phone)! };
      const ok = await deps.updateCampaign(c, { recipients: targets });
      if (!ok) return { ...result, stopReason: "lock_lost" };
      c = { ...c, recipients: targets };
    }
  }

  const sendable = targets.filter(isSendableTarget).length;
  if (sendable === 0) {
    const unresolved = unresolvedOf(targets).length;
    await deps.updateCampaign(c, {
      status: "falhou",
      last_error:
        c.recipient_source === "external_list"
          ? `Nenhum número da lista pode receber: todos foram bloqueados (${unresolved} não enviado(s)). Veja o relatório da campanha.`
          : `Nenhum destinatário corresponde a um jogador cadastrado (${unresolved} não enviado(s)). Veja o relatório da campanha.`,
      locked_at: null,
      locked_by: null,
    });
    return { ...result, status: "falhou", stopReason: "none_resolved" };
  }

  // 2. Send loop.
  const rate = Math.max(1, c.rate_per_minute ?? SMS_CAMPAIGN_DEFAULT_RATE);
  // Bulk path: as fast as the provider allows. The pace comes from the
  // channel budget (channel_rate_limits, sized to the account limit), not from
  // rate_per_minute, which the composer always fills with the 1000 default.
  // Infobip bulk (unthrottled): no quota nor channel budget; batches of
  // SMS_CAMPAIGN_BULK_BATCH back to back until the run's deadline (one huge
  // batch would spend the whole 45 s budget preparing links/logs/credits).
  const bulk = Boolean(deps.sendBatch);
  const unthrottled = bulk && deps.unthrottled === true;
  const quota = unthrottled
    ? Number.POSITIVE_INFINITY
    : bulk
      ? SMS_CAMPAIGN_MAX_PER_TICK
      : campaignTickQuota(rate, opts.tickSeconds ?? SMS_CAMPAIGN_TICK_SECONDS);
  const cap = deps.sendConcurrencyCap ? await deps.sendConcurrencyCap(c) : null;
  const concurrency =
    cap && cap > 0 ? Math.min(campaignConcurrency(rate), cap) : campaignConcurrency(rate);
  const trigger = `campanha:${c.name}:${c.route}`;
  let cursor = Math.max(0, c.sent_cursor ?? 0);
  let processedSendable = 0;
  let lastError: string | null = null;
  let lastBatchMs = 0;
  const seenKeys = new Set<string>();
  let stop: CampaignTickResult["stopReason"] | null = null;
  let zeroGrants = 0;

  while (cursor < targets.length) {
    if (processedSendable >= quota) {
      stop = "quota";
      break;
    }
    if (deps.now() + lastBatchMs >= opts.deadline) {
      stop = "deadline";
      break;
    }
    const batchStartedAt = deps.now();
    const gate: ProviderGateDecision = deps.providerGate
      ? await deps.providerGate()
      : { mode: "closed" };
    if (gate.mode === "open") {
      // Provider refuses the account (or the chosen account is gone): nothing
      // is sent, the cursor stays.
      lastError = gate.message;
      stop = gate.accountUnavailable ? "account_unavailable" : "provider_unavailable";
      break;
    }
    const want =
      gate.mode === "probe"
        ? 1
        : unthrottled
          ? campaignBulkBatchSize(targets.length)
          : bulk
            ? campaignBulkBatchSize(quota - processedSendable)
            : campaignBatchSize(concurrency, quota - processedSendable);

    // Collect the next window in cursor order: skipped (unresolved) entries are
    // free; sendable ones count towards the batch size.
    const items: BatchItem[] = [];
    let sendableInWindow = 0;
    for (let i = cursor; i < targets.length && sendableInWindow < want; i++) {
      const t = targets[i];
      if (!isSendableTarget(t)) {
        items.push({ kind: "skip", target: t });
        continue;
      }
      const key = await targetDeliveryKey(c.id, t);
      items.push({ kind: "send", target: t, key });
      sendableInWindow++;
    }

    // Dedupe by (campaign, player): already accepted in a previous run/crash, or
    // the same player listed twice. Checked before the contact limit so a
    // re-processed batch never stalls on the message it already delivered.
    const keysToCheck = items
      .filter((it): it is Extract<BatchItem, { kind: "send" }> => it.kind === "send")
      .map((it) => it.key)
      .filter((k) => !seenKeys.has(k));
    const accepted = keysToCheck.length
      ? await deps.findAcceptedDeliveryKeys(keysToCheck)
      : new Set<string>();
    // seenKeys only learns keys of items that were actually processed (below):
    // a recipient cut off by the budget is sent in the next round, not
    // mistaken for a duplicate.
    const windowKeys = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "send") continue;
      if (seenKeys.has(it.key) || accepted.has(it.key) || windowKeys.has(it.key)) {
        items[i] = { kind: "dup", target: it.target, key: it.key };
      }
      windowKeys.add(it.key);
    }

    // Campaigns are not frequency-capped: the per-player contact limit
    // (journey_contact_limits) applies to journeys only.
    let batch = items;

    // Provider/tenant budget for the sends actually going out. A partial grant
    // does NOT end the tick (I1): the granted part is sent and the loop asks
    // again (acquireSendBudget waits briefly for refills, so the loop paces
    // itself at the bucket rate) until the deadline or the quota. Only
    // MAX_ZERO_GRANTS empty grants in a row (channel paused/contended) stop it.
    const sendCount = batch.filter((it) => it.kind === "send").length;
    if (sendCount > 0 && !unthrottled) {
      const granted = Math.max(
        0,
        Math.min(sendCount, await deps.acquireSendBudget(c.tenant_id, sendCount)),
      );
      if (granted < sendCount) {
        let seen = 0;
        let end = batch.length;
        for (let i = 0; i < batch.length; i++) {
          if (batch[i].kind !== "send") continue;
          if (seen === granted) {
            end = i;
            break;
          }
          seen++;
        }
        batch = batch.slice(0, end);
        if (granted === 0 && ++zeroGrants >= MAX_ZERO_GRANTS) stop = "budget";
      }
      if (granted > 0) zeroGrants = 0;
    }
    if (batch.length === 0) {
      if (stop) break;
      continue;
    }
    for (const it of batch) if (it.kind !== "skip") seenKeys.add(it.key);

    const sends = batch.filter(
      (it): it is Extract<BatchItem, { kind: "send" }> => it.kind === "send",
    );
    const sendPlayerIds = Array.from(
      new Set(sends.map((s) => s.target.playerId).filter((id): id is string => Boolean(id))),
    );
    const vars = sendPlayerIds.length
      ? await deps.loadPlayerVariables(sendPlayerIds, c.tenant_id)
      : new Map<string, Record<string, string>>();
    const varsOf = (t: CampaignTarget) =>
      withListName(t, t.playerId ? (vars.get(t.playerId) ?? null) : null);
    let outcomes: SendOutcome[];
    let deferredError: string | null = null;
    if (deps.sendBatch && sends.length > 0) {
      try {
        outcomes = await deps.sendBatch({
          campaign: c,
          items: sends.map((it) => ({
            target: it.target,
            deliveryKey: it.key,
            variables: varsOf(it.target),
          })),
        });
      } catch (error) {
        outcomes = [];
        deferredError = error instanceof Error ? error.message : String(error);
      }
    } else {
      outcomes = await runPool(sends, concurrency, async (it) => {
        try {
          return await deps.send({
            campaign: c,
            target: it.target,
            deliveryKey: it.key,
            variables: varsOf(it.target),
          });
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      });
    }
    // QA I1: a retryable failure (nothing reached the provider: connection
    // refused, no credentials, 101/505, write-ahead failure of a later chunk)
    // must not be burnt by the cursor. The batch is cut at the FIRST retryable
    // recipient (cursor order preserved): everything before it is counted and
    // checkpointed; from it onwards is re-processed next tick (accepted items
    // after the cut are deduped by their delivery key, never resent).
    //
    // PG3 final fix I3: a recipient the house's wallet refused is cut the same
    // way (not counted as failed, cursor stays before it) and pauses the
    // campaign: every later recipient would be refused too.
    const firstRetryable =
      deferredError !== null
        ? 0
        : outcomes.findIndex(
            (o) =>
              !o?.ok &&
              (o?.retryable ||
                o?.insufficientBalance ||
                o?.expertCap ||
                o?.expertInactive ||
                o?.channelDisabled ||
                o?.ownAccountPaused),
          );
    if (firstRetryable >= 0) {
      const cut = deferredError === null ? outcomes[firstRetryable] : undefined;
      const noBalance = cut?.insufficientBalance === true;
      const expertStop = cut?.channelDisabled
        ? ("channel_disabled" as const)
        : cut?.ownAccountPaused
          ? ("own_account_paused" as const)
          : cut?.expertInactive
            ? ("expert_inactive" as const)
            : cut?.expertCap
              ? ("expert_cap" as const)
              : null;
      lastError = expertStop
        ? expertStop === "expert_cap"
          ? SMS_CAMPAIGN_EXPERT_CAP_MESSAGE
          : expertStop === "channel_disabled"
            ? SMS_CAMPAIGN_CHANNEL_DISABLED_MESSAGE
            : expertStop === "own_account_paused"
              ? SMS_CAMPAIGN_OWN_ACCOUNT_PAUSED_MESSAGE
              : SMS_CAMPAIGN_EXPERT_INACTIVE_MESSAGE
        : noBalance
          ? SMS_CAMPAIGN_NO_BALANCE_MESSAGE
          : (deferredError ?? outcomes[firstRetryable]?.error ?? "Provedor SMS indisponível");
      stop = expertStop ?? (noBalance ? "insufficient_balance" : "provider_unavailable");
      const cutKey = sends[firstRetryable]?.key;
      const cutAt = batch.findIndex((it) => it.kind === "send" && it.key === cutKey);
      batch = cutAt >= 0 ? batch.slice(0, cutAt) : [];
      outcomes = outcomes.slice(0, firstRetryable);
      if (batch.length === 0) break;
    }
    let batchSent = 0;
    let batchDedup = batch.filter((it) => it.kind === "dup").length;
    let batchFailed = 0;
    for (const o of outcomes) {
      if (o?.ok && o.alreadySent) batchDedup++;
      else if (o?.ok) {
        batchSent++;
        if (o.pendingConfirmation) {
          result.pendingConfirmation = (result.pendingConfirmation ?? 0) + 1;
          lastError = `SMS aguardando confirmação do provedor: ${o.error ?? "sem resposta"}`;
        }
      } else {
        batchFailed++;
        if (o?.error) lastError = o.error;
      }
    }
    // Ruling (final-2): an earlier failure or pending confirmation in this
    // batch must not replace the pause reason.
    if (stop === "insufficient_balance") lastError = SMS_CAMPAIGN_NO_BALANCE_MESSAGE;
    if (stop === "expert_cap") lastError = SMS_CAMPAIGN_EXPERT_CAP_MESSAGE;
    if (stop === "expert_inactive") lastError = SMS_CAMPAIGN_EXPERT_INACTIVE_MESSAGE;
    if (stop === "channel_disabled") lastError = SMS_CAMPAIGN_CHANNEL_DISABLED_MESSAGE;
    if (stop === "own_account_paused") lastError = SMS_CAMPAIGN_OWN_ACCOUNT_PAUSED_MESSAGE;
    result.sent += batchSent;
    result.deduplicated += batchDedup;
    result.failed += batchFailed;
    processedSendable += batch.filter((it) => it.kind !== "skip").length;

    // 3. Cursor only moves after the batch was sent and logged.
    cursor += batch.length;
    result.advanced += batch.length;
    const ok = await deps.updateCampaign(c, {
      sent_cursor: cursor,
      sent_count: (c.sent_count ?? 0) + result.sent,
      deduplicated_count: (c.deduplicated_count ?? 0) + result.deduplicated,
      failed_count: (c.failed_count ?? 0) + result.failed,
      last_error: lastError ?? c.last_error ?? null,
      locked_at: new Date(deps.now()).toISOString(),
    });
    if (!ok) return { ...result, stopReason: "lock_lost" };
    lastBatchMs = deps.now() - batchStartedAt;
    if (stop) break;
  }

  const isDone = cursor >= targets.length;
  const totalSent = (c.sent_count ?? 0) + result.sent;
  const totalDedup = (c.deduplicated_count ?? 0) + result.deduplicated;
  result.status = isDone
    ? totalSent + totalDedup === 0
      ? "falhou"
      : "enviado"
    : stop === "insufficient_balance" ||
        stop === "expert_cap" ||
        stop === "own_account_paused" ||
        stop === "account_unavailable"
      ? "pausada"
      : stop === "expert_inactive" || stop === "channel_disabled"
        ? "cancelada"
        : "enviando";
  result.stopReason = isDone ? "done" : (stop ?? "quota");
  const patch: Record<string, unknown> = {
    status: result.status,
    locked_at: null,
    locked_by: null,
  };
  if (
    result.stopReason === "provider_unavailable" ||
    result.stopReason === "account_unavailable" ||
    result.stopReason === "insufficient_balance" ||
    result.stopReason === "expert_cap" ||
    result.stopReason === "expert_inactive" ||
    result.stopReason === "channel_disabled" ||
    result.stopReason === "own_account_paused"
  )
    patch.last_error = lastError;
  await deps.updateCampaign(c, patch);
  return result;
}

/** Minimal query-builder shape `resumePausedSmsCampaign` needs. */
type ResumeDb = {
  from: (table: string) => {
    update: (patch: Record<string, unknown>) => {
      eq: (
        col: string,
        value: unknown,
      ) => {
        eq: (
          col: string,
          value: unknown,
        ) => {
          eq: (
            col: string,
            value: unknown,
          ) => {
            select: (columns: string) => PromiseLike<{
              data: unknown;
              error: { message: string } | null;
            }>;
          };
        };
      };
    };
  };
};

/**
 * PG3 final fix I3 — "Retomar" on a campaign paused for lack of balance:
 * back to 'enviando' with no lock (claim_due_sms_campaigns picks it on the
 * next tick), cursor and counters kept, last_error cleared. Only a 'pausada'
 * campaign of this house is touched; returns false otherwise. If the house
 * still has no balance, the next tick pauses it again at the same recipient.
 */
export async function resumePausedSmsCampaign(
  db: unknown,
  args: { tenantId: string; campaignId: string },
): Promise<boolean> {
  const { data, error } = await (db as ResumeDb)
    .from("sms_campaigns")
    .update({ status: "enviando", last_error: null, locked_at: null, locked_by: null })
    .eq("id", args.campaignId)
    .eq("tenant_id", args.tenantId)
    .eq("status", "pausada")
    .select("id");
  if (error) throw new Error(error.message);
  return Array.isArray(data) && data.length > 0;
}

type LooseQuery = PromiseLike<{ data: unknown; error: { message: string } | null }> & {
  select: (columns: string) => LooseQuery;
  update: (patch: Record<string, unknown>) => LooseQuery;
  eq: (col: string, value: unknown) => LooseQuery;
  maybeSingle: () => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

/** Statuses a house can still cancel: nothing sent yet, or paused for balance. */
const CANCELLABLE_SMS_CAMPAIGN_STATUSES = ["agendada", "pausada"];

export type CancelledSmsCampaign = {
  previousStatus: string;
  row: { id: string; name: string | null; scheduled_at: string | null; total_count: number | null };
};

/**
 * Cancels an 'agendada' or (Ruling final-2) 'pausada' campaign of this house,
 * keeping the reason in last_error. The update is guarded by the status just
 * read, so a campaign the dispatcher claimed in between is never cancelled.
 * Returns null when the campaign is not cancellable.
 */
export async function cancelSmsCampaignRow(
  db: unknown,
  args: { tenantId: string; campaignId: string; lastError: string },
): Promise<CancelledSmsCampaign | null> {
  const from = () => (db as { from: (table: string) => LooseQuery }).from("sms_campaigns");
  const { data: current, error: readError } = await from()
    .select("id, status")
    .eq("id", args.campaignId)
    .eq("tenant_id", args.tenantId)
    .maybeSingle();
  if (readError) throw new Error(readError.message);
  const previousStatus = (current as { status?: string } | null)?.status;
  if (!previousStatus || !CANCELLABLE_SMS_CAMPAIGN_STATUSES.includes(previousStatus)) return null;
  const { data: updated, error } = await from()
    .update({ status: "cancelada", last_error: args.lastError })
    .eq("id", args.campaignId)
    .eq("tenant_id", args.tenantId)
    .eq("status", previousStatus)
    .select("id, name, scheduled_at, total_count")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!updated) return null;
  return { previousStatus, row: updated as CancelledSmsCampaign["row"] };
}
