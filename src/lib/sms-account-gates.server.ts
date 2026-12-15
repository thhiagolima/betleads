// One dispatcher run's view of the SMS provider breakers, one per provider
// account (sms-provider-breaker.server.ts). A run handles houses on different
// accounts, so every SMS item is admitted against the breaker of ITS house's
// account:
//   closed : sent.
//   open   : handed back untouched (no attempt consumed) until the retry time.
//   probe  : this run holds the half-open probe of that account: exactly ONE
//            item is sent; the others of that account wait for its verdict.
// Houses on other accounts are never affected by an account that is down.
//
// Conta própria (Task 9): a house-owned account that stops answering (request
// timeouts, OWNED_ACCOUNT_REQUEST_TIMEOUT_MS) opens ITS breaker after
// OWNED_SMS_TIMEOUT_BREAKER_THRESHOLD consecutive timeouts on this instance
// (noteOwnedSmsTransport). Never the platform `sms` breaker, never the global
// 429 throttle (dispatch_rate_state 'sms').

import {
  ProviderAccountUnavailableError,
  resolveSmsAccount,
} from "./provider-accounts.server";
import {
  acquireSmsSendGate,
  reportSmsProviderAccountFailure,
  BREAKER_CACHE_MS,
  breakerRetryAt,
  cachedSmsBreaker,
  PLATFORM_SMS_BREAKER_KEY,
  readSmsBreaker,
  releaseSmsProbe,
  smsAccountAlertLabel,
  smsBreakerKey,
  smsSuspendedMessage,
  type BreakerSnapshot,
} from "./sms-provider-breaker.server";

/** Consecutive timeouts of one owned account that open its breaker. */
export const OWNED_SMS_TIMEOUT_BREAKER_THRESHOLD = 3;

const ownedTimeouts = new Map<string, number>();

/** Consecutive timeouts counted for an owned account on this instance (tests/observability). */
export function ownedSmsTimeoutCount(accountId: string): number {
  return ownedTimeouts.get(accountId) ?? 0;
}

/** Test hook. */
export function __resetOwnedSmsTimeoutsForTests() {
  ownedTimeouts.clear();
}

/**
 * Transport verdict of one SMS sent through `account`. Only house-owned
 * accounts are counted (platform accounts: no-op). A timeout is a failure of
 * the account: at the threshold (or straight away while its breaker is not
 * closed, e.g. a half-open probe that timed out) the account's own breaker
 * `sms:<id>` opens. Any HTTP answer resets the count. Never throws.
 */
export async function noteOwnedSmsTransport(args: {
  account: { id: string; ownerTenantId: string | null; provider?: string; label?: string };
  /** The request was aborted by the timeout (no HTTP response). */
  timedOut: boolean;
  /** The provider answered with an HTTP status (whatever it was). */
  answered: boolean;
  sendStartedAt: Date;
  error: string;
}): Promise<void> {
  const { account } = args;
  if (account.ownerTenantId === null) return;
  if (args.answered) {
    ownedTimeouts.delete(account.id);
    return;
  }
  if (!args.timedOut) return;
  const count = (ownedTimeouts.get(account.id) ?? 0) + 1;
  const key = smsBreakerKey(account.id);
  if (key === PLATFORM_SMS_BREAKER_KEY) return;
  if (count < OWNED_SMS_TIMEOUT_BREAKER_THRESHOLD && cachedSmsBreaker(key).state === "closed") {
    ownedTimeouts.set(account.id, count);
    return;
  }
  ownedTimeouts.delete(account.id);
  console.warn("[sms-gates] conta própria sem resposta: breaker da conta", {
    key,
    timeouts: count,
  });
  await reportSmsProviderAccountFailure({
    reason: "timeout",
    error: args.error,
    sendStartedAt: args.sendStartedAt,
    key,
    accountLabel: smsAccountAlertLabel(account),
  });
}

type Gate = {
  mode: "closed" | "open" | "probe";
  snapshot: BreakerSnapshot | null;
  checkedAt: number;
  /** Item sending the probe of this account right now. */
  probeItem: string | null;
  /** This run took the probe of this account at some point (released at the end). */
  heldProbe: boolean;
};

/**
 * Breaker key of the account that sends the house's SMS (`accountId`: the
 * account chosen for a campaign; empty = the house's default). null when
 * that account is unavailable: there is nothing to gate, the send itself
 * fails as `misconfigured`.
 */
export async function smsBreakerKeyForTenant(
  tenantId: string | null | undefined,
  accountId?: string | null,
): Promise<string | null> {
  try {
    return smsBreakerKey((await resolveSmsAccount(tenantId, accountId)).id);
  } catch (error) {
    if (error instanceof ProviderAccountUnavailableError) return null;
    throw error;
  }
}

export type SmsAdmission =
  | { mode: "closed" | "probe"; key: string | null }
  | {
      mode: "open";
      key: string;
      snapshot: BreakerSnapshot;
      message: string;
      /** Only waiting for this run's probe verdict (not refused): retry next tick. */
      probeInFlight: boolean;
    };

export class SmsAccountGates {
  private readonly gates = new Map<string, Gate>();
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(readonly holder: string) {}

  keyFor(tenantId: string | null | undefined, accountId?: string | null): Promise<string | null> {
    return smsBreakerKeyForTenant(tenantId, accountId);
  }

  /**
   * Re-asks the breaker of `key` (another process may have opened/closed it).
   * Also called up front by a run so an account already down is excluded
   * from its first claim; it may take that account's half-open probe.
   */
  async refresh(key: string) {
    const gate = this.gates.get(key);
    // While our probe is in flight its verdict decides; nothing else may send.
    if (gate?.probeItem) return;
    if (gate && Date.now() - gate.checkedAt < BREAKER_CACHE_MS) return;
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = (async () => {
        const decision = await acquireSmsSendGate(this.holder, key);
        const previous = this.gates.get(key);
        this.gates.set(key, {
          mode: decision.mode,
          snapshot: decision.mode === "closed" ? null : decision.snapshot,
          checkedAt: Date.now(),
          probeItem: previous?.probeItem ?? null,
          heldProbe: (previous?.heldProbe ?? false) || decision.mode === "probe",
        });
      })().finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    await pending;
  }

  /**
   * Admission of one SMS item (`itemId` identifies it for the probe verdict).
   * `accountId`: account chosen for a campaign (empty = the house's default).
   */
  async admit(
    tenantId: string | null | undefined,
    itemId: string,
    accountId?: string | null,
  ): Promise<SmsAdmission> {
    const key = await this.keyFor(tenantId, accountId);
    if (key === null) return { mode: "closed", key };
    await this.refresh(key);
    const gate = this.gates.get(key)!;
    if (gate.mode === "closed") {
      // A send of this process just opened it (reportSmsProviderAccountFailure
      // updates the cache): stop now instead of at the next refresh.
      const latest = cachedSmsBreaker(key);
      if (latest.state !== "open") return { mode: "closed", key };
      gate.mode = "open";
      gate.snapshot = latest;
    }
    if (gate.mode === "probe" && gate.probeItem === null) {
      gate.probeItem = itemId;
      console.warn("[sms-gates] breaker half-open: probing with one item", {
        key,
        itemId,
        holder: this.holder,
      });
      return { mode: "probe", key };
    }
    const snapshot = gate.snapshot ?? cachedSmsBreaker(key);
    return {
      mode: "open",
      key,
      snapshot,
      message: smsSuspendedMessage(snapshot),
      probeInFlight: gate.mode === "probe",
    };
  }

  /** After the probe item: learn the verdict (closed / reopened / still ours). */
  async settle(itemId: string) {
    for (const [key, gate] of this.gates) {
      if (gate.probeItem !== itemId) continue;
      gate.probeItem = null;
      const snapshot = await readSmsBreaker({ force: true, key });
      gate.checkedAt = Date.now();
      if (snapshot.state === "closed") {
        gate.mode = "closed";
        gate.snapshot = null;
      } else if (snapshot.state === "open") {
        gate.mode = "open";
        gate.snapshot = snapshot;
      }
      // Still half_open: the probe never got a provider verdict (exit,
      // consent, per-lead error...): the next item of that account probes.
    }
  }

  /**
   * The provider refused the account of this house on a regular (non-probe)
   * send: no further item of that account is sent by this run.
   */
  async markOpen(tenantId: string | null | undefined, itemId: string, accountId?: string | null) {
    const key = await this.keyFor(tenantId, accountId);
    if (key === null) return;
    const gate = this.gates.get(key);
    if (gate?.probeItem === itemId) return; // settle() reads the verdict
    this.gates.set(key, {
      mode: "open",
      snapshot: cachedSmsBreaker(key),
      checkedAt: Date.now(),
      probeItem: gate?.probeItem ?? null,
      heldProbe: gate?.heldProbe ?? false,
    });
  }

  /** When an item of this house held back by its breaker should come back. */
  async retryAt(
    tenantId: string | null | undefined,
    fallbackMs: number,
    accountId?: string | null,
  ): Promise<string> {
    const key = await this.keyFor(tenantId, accountId);
    const snapshot = key === null ? null : cachedSmsBreaker(key);
    return breakerRetryAt(snapshot && snapshot.state !== "closed" ? snapshot : null, fallbackMs);
  }

  /** Breaker keys this run must not send through right now. */
  blockedKeys(): Set<string> {
    const blocked = new Set<string>();
    for (const [key, gate] of this.gates) {
      if (gate.mode === "open" || (gate.mode === "probe" && gate.probeItem !== null)) {
        blocked.add(key);
      }
    }
    return blocked;
  }

  /** Houses (of `tenantIds`) whose SMS account is blocked for this run. */
  async blockedTenants(tenantIds: readonly string[]): Promise<string[]> {
    const blocked = this.blockedKeys();
    if (blocked.size === 0) return [];
    const out: string[] = [];
    for (const tenantId of tenantIds) {
      const key = await this.keyFor(tenantId);
      if (key !== null && blocked.has(key)) out.push(tenantId);
    }
    return out;
  }

  /** Mode of the platform account's gate, for run metrics ("closed" if never asked). */
  modeOf(key: string): Gate["mode"] {
    return this.gates.get(key)?.mode ?? "closed";
  }

  /** Probes taken without a provider verdict go back to the next worker. */
  async release() {
    for (const [key, gate] of this.gates) {
      if (gate.heldProbe) await releaseSmsProbe(this.holder, key);
    }
  }
}
