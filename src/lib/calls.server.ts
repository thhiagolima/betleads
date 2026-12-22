// Helpers server-only do módulo Ligações IA.
// Renderização de variáveis, hash de cache, integração com ElevenLabs e upload de áudio.
// NUNCA importar este arquivo a partir de código client.

import { createHash } from "crypto";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { evaluateVoiceContactPolicy } from "./consent.server";
import { logCallHistoryInsertError } from "./voice-history-log";
import { callInfobipVoice, normalizeE164BR } from "./infobip-voice.server";
import { assertTenantNotDemoForSend, listDemoTenantIds } from "./tenant-access.server";
import { isChannelEnabled } from "./tenant-channels.server";
import { isDemoBlockedError } from "./demo-tenant";
import { ExpertVoiceGate, loadExpertQueueOwners } from "./expert-voice.server";
import { runBoundedPool } from "./rate-limit/pool";
import { loadHouseLinks } from "./house-links.server";
import { normalizeBrazilianPhone } from "./phone-normalization";
import { DEFAULT_CURRENCY, formatMoney, type TenantCurrency } from "./currency";

// ============================================================
// Tipos
// ============================================================
export interface VoiceSettings {
  stability: number;
  similarity_boost: number;
  style: number;
  speed: number;
  use_speaker_boost: boolean;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  stability: 0.5,
  similarity_boost: 0.75,
  style: 0.5,
  speed: 1.0,
  use_speaker_boost: true,
};

export interface LeadLike {
  id?: string | null;
  /** Casa do lead; só usada para achar a moeda quando o chamador não a tem. */
  tenant_id?: string | null;
  nome?: string | null;
  telefone?: string | null;
  email?: string | null;
  saldo_carteira?: number | null;
  ultimo_login?: string | null;
  ultimo_jogo?: string | null;
  ultimo_deposito?: string | null;
  total_depositado?: number | null;
  status?: string | null;
  expert?: string | null;
  vip?: boolean | null;
  risco?: string | null;
}

// Dados fake para preview manual quando não há lead selecionado.
export const FAKE_LEAD: LeadLike = {
  id: null,
  nome: "Pedro Silva",
  telefone: "+5511999990000",
  saldo_carteira: 73.5,
  ultimo_login: new Date(Date.now() - 8 * 86400000).toISOString(),
  ultimo_jogo: new Date(Date.now() - 12 * 86400000).toISOString(),
  ultimo_deposito: new Date(Date.now() - 21 * 86400000).toISOString(),
  total_depositado: 1200,
  status: "ativo",
  expert: "Equipe BETLEADS",
  vip: false,
  risco: "baixo",
};

// ============================================================
// Formatadores
// ============================================================
/** Valor da casa (saldo, depósitos) na moeda dela. */
function money(value: number | null | undefined, currency: TenantCurrency): string {
  return formatMoney(value == null || Number.isNaN(Number(value)) ? 0 : Number(value), currency);
}

function firstName(full: string | null | undefined): string {
  if (!full) return "amigo";
  return full.trim().split(/\s+/)[0] ?? "amigo";
}

function daysSince(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

function safe(value: string | number | null | undefined, fallback: string): string {
  if (value === null || value === undefined || value === "") return fallback;
  return String(value);
}

// ============================================================
// Renderização de variáveis
// ============================================================
export function buildVariables(
  lead: LeadLike,
  currency: TenantCurrency = DEFAULT_CURRENCY,
): Record<string, string> {
  const dl = daysSince(lead.ultimo_login);
  const dj = daysSince(lead.ultimo_jogo);
  const dd = daysSince(lead.ultimo_deposito);

  return {
    primeiro_nome: firstName(lead.nome),
    nome: safe(lead.nome, "amigo"),
    telefone: safe(lead.telefone, ""),
    saldo: money(lead.saldo_carteira ?? 0, currency),
    ultimo_login: lead.ultimo_login
      ? new Date(lead.ultimo_login).toLocaleDateString("pt-BR")
      : "há algum tempo",
    dias_sem_login: dl == null ? "alguns dias" : String(dl),
    ultimo_jogo: lead.ultimo_jogo
      ? new Date(lead.ultimo_jogo).toLocaleDateString("pt-BR")
      : "há algum tempo",
    dias_sem_jogar: dj == null ? "alguns dias" : String(dj),
    ultimo_deposito: lead.ultimo_deposito
      ? new Date(lead.ultimo_deposito).toLocaleDateString("pt-BR")
      : "há algum tempo",
    dias_sem_depositar: dd == null ? "alguns dias" : String(dd),
    total_depositado: money(lead.total_depositado ?? 0, currency),
    categoria: lead.vip ? "VIP" : safe(lead.risco, "regular"),
    status_lead: safe(lead.status, "ativo"),
    nome_expert: safe(lead.expert, "Equipe BETLEADS"),
    link_deposito: "https://betleads.app/depositar",
  };
}

export function renderCallScript(
  scriptContent: string,
  lead: LeadLike,
  currency: TenantCurrency = DEFAULT_CURRENCY,
): string {
  const vars = buildVariables(lead, currency);
  return scriptContent.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const v = vars[key];
    return v ?? "";
  });
}

// ============================================================
// Hash de cache
// ============================================================
export function computeAudioHash(input: {
  rendered_text: string;
  voice_id: string;
  provider: string;
  voice_settings: VoiceSettings;
}): string {
  const normalized = JSON.stringify({
    t: input.rendered_text,
    v: input.voice_id,
    p: input.provider,
    s: input.voice_settings,
  });
  return createHash("sha256").update(normalized).digest("hex");
}

// ============================================================
// ElevenLabs
// ============================================================
function requireElevenLabsKey(): string {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) {
    throw new Error("ELEVENLABS_API_KEY não está configurada");
  }
  return key;
}

export function defaultVoiceId(): string {
  return process.env.ELEVENLABS_DEFAULT_VOICE_ID || "JBFqnCBsd6RMkjVDRZzb";
}

export function defaultModelId(): string {
  return process.env.ELEVENLABS_MODEL_ID || "eleven_multilingual_v2";
}

/**
 * Text-to-speech through ElevenLabs. Throws DemoTenantBlockedError
 * (DEMO_SEND_BLOCKED) for a demo/unknown/missing tenant before the request.
 */
export async function callElevenLabs(params: {
  tenantId: string;
  text: string;
  voiceId: string;
  voiceSettings: VoiceSettings;
}): Promise<ArrayBuffer> {
  const apiKey = requireElevenLabsKey();
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${params.voiceId}?output_format=mp3_44100_128`;
  await assertTenantNotDemoForSend(params.tenantId);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "xi-api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text: params.text,
      model_id: defaultModelId(),
      voice_settings: {
        stability: params.voiceSettings.stability,
        similarity_boost: params.voiceSettings.similarity_boost,
        style: params.voiceSettings.style,
        use_speaker_boost: params.voiceSettings.use_speaker_boost,
        speed: params.voiceSettings.speed,
      },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`ElevenLabs falhou (${res.status}): ${errText || res.statusText}`);
  }
  return res.arrayBuffer();
}

// ============================================================
// Upload no storage
// ============================================================
export async function uploadAudioToStorage(
  audioBuffer: ArrayBuffer,
  hash: string,
): Promise<{ path: string; signedUrl: string }> {
  const path = `generated/${hash}.mp3`;
  const { error: upErr } = await supabaseAdmin.storage
    .from("call-audios")
    .upload(path, new Uint8Array(audioBuffer), {
      contentType: "audio/mpeg",
      upsert: true,
    });
  if (upErr) throw new Error(`Falha ao salvar áudio: ${upErr.message}`);

  const { data: signed, error: signErr } = await supabaseAdmin.storage
    .from("call-audios")
    .createSignedUrl(path, 60 * 60 * 24 * 7); // 7 dias
  if (signErr || !signed) {
    throw new Error(`Falha ao gerar URL do áudio: ${signErr?.message ?? "desconhecido"}`);
  }
  return { path, signedUrl: signed.signedUrl };
}

// ============================================================
// Montagem de payload para provedor de telefonia
// ============================================================
export function buildProviderPayload(
  template: Record<string, unknown>,
  data: {
    phone: string;
    audio_url: string;
    lead_name: string;
    call_queue_id: string;
    callback_url: string;
  },
): Record<string, unknown> {
  const replace = (val: unknown): unknown => {
    if (typeof val === "string") {
      return val
        .replace(/\{telefone\}/g, data.phone)
        .replace(/\{audio_url\}/g, data.audio_url)
        .replace(/\{nome\}/g, data.lead_name)
        .replace(/\{call_queue_id\}/g, data.call_queue_id)
        .replace(/\{callback_url\}/g, data.callback_url);
    }
    if (Array.isArray(val)) return val.map(replace);
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = replace(v);
      }
      return out;
    }
    return val;
  };
  return replace(template) as Record<string, unknown>;
}

function positiveSeconds(value: unknown): number | null {
  const seconds = Number(value);
  return value != null && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/**
 * The tenant player behind a queued phone (`players.telefone` is stored
 * canonical), the most recently updated one on duplicates. Null when the
 * number is not a player or the lookup fails: the script then renders with
 * neutral fallbacks instead of failing the call.
 */
async function findPlayerByPhone(tenantId: string, phone: string): Promise<LeadLike | null> {
  const telefone = normalizeBrazilianPhone(phone);
  if (!telefone) return null;
  const { data, error } = await supabaseAdmin
    .from("players")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("telefone", telefone)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("[voice-queue] player lookup by phone failed", { error: error.message });
    return null;
  }
  return data as LeadLike | null;
}

/**
 * Duration of a queued call's generated audio (call_queue.audio_generation_id),
 * used as the reservation's maxSeconds. Null when unknown; never throws (the
 * env default is a safe cap).
 */
export async function audioGenerationSeconds(
  client: unknown,
  tenantId: string,
  audioGenerationId: string,
): Promise<number | null> {
  try {
    const { data } = await (client as typeof supabaseAdmin)
      .from("call_audio_generations")
      .select("duration_seconds")
      .eq("id", audioGenerationId)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    return positiveSeconds(data?.duration_seconds);
  } catch {
    return null;
  }
}

/** Copy shown when the house's wallet refuses a call's reservation. */
export const VOICE_INSUFFICIENT_BALANCE_MESSAGE = "Saldo insuficiente";

/** How far a house's due items move when its wallet refuses a call. */
const VOICE_NO_BALANCE_RETRY_MS = 15 * 60_000;

/**
 * In-progress status of a call_queue row between the dispatcher's claim and
 * the provider answer (then waiting_provider / failed). A crash in between
 * leaves it here; the observability "recover stuck" action moves old ones to
 * queued, never back to audio_ready, so a claimed row is never dialed twice.
 */
export const VOICE_QUEUE_CLAIMED_STATUS = "calling";

/** Wallet delivery key of a queue item: reference `voice:<queue id>[:gen]`. */
export function voiceQueueBillingKey(callQueueId: string): string {
  return callQueueId;
}

export type VoiceDispatchOutcome =
  | "ok"
  | "insufficient_balance"
  | "expert_cap"
  | "expert_inactive"
  | "channel_disabled"
  | "owned_account_busy"
  | "transient"
  | "failed";

/** Conta própria (Task 9): a queued call held back by its account's in-flight limit comes back this soon. */
export const VOICE_OWNED_ACCOUNT_BUSY_RETRY_MS = 30_000;
/** A call refused with 429 (calls per minute used up) comes back on the next tick. */
export const VOICE_RATE_LIMITED_RETRY_MS = 60_000;

/**
 * How a queued call's dispatch result is handled. The wallet refusal
 * (`errorKind: "insufficient_balance"`, status 0) is checked BEFORE the
 * transient rule: status 0 alone means "no provider response" and re-queues
 * the item in 5 minutes, which for a house without balance would repeat
 * forever. Only the explicit errorKind means the house's wallet; a provider
 * 402 without it keeps its old (final) classification.
 */
export function classifyVoiceDispatchResult(result: {
  ok: boolean;
  status: number;
  body: unknown;
  errorKind?: string | null;
}): VoiceDispatchOutcome {
  if (result.ok) return "ok";
  if (result.errorKind === "insufficient_balance") return "insufficient_balance";
  if (result.errorKind === "expert_cap") return "expert_cap";
  if (result.errorKind === "expert_inactive") return "expert_inactive";
  // Voice turned off for the house: never dialed nor reserved (status 0).
  if (result.errorKind === "channel_disabled") return "channel_disabled";
  // Conta própria (Task 9): the house's own account is at its in-flight
  // limit. Never dialed nor reserved; checked before status 429 (transient).
  if (result.errorKind === "owned_account_busy") return "owned_account_busy";
  const body = (result.body ?? {}) as { non_json?: boolean };
  if (
    result.status === 0 ||
    result.status === 429 ||
    (result.status >= 500 && result.status < 600) ||
    body?.non_json === true
  )
    return "transient";
  return "failed";
}

/** Items dialed in parallel per dispatcher run (VOICE_DISPATCH_CONCURRENCY). */
export const VOICE_DISPATCH_CONCURRENCY_LIMITS = { default: 10, min: 1, max: 50 } as const;

/** VOICE_DISPATCH_CONCURRENCY as an integer clamped to 1..50 (default 10). */
export function resolveVoiceDispatchConcurrency(
  env: Record<string, string | undefined> = process.env,
): number {
  const { default: fallback, min, max } = VOICE_DISPATCH_CONCURRENCY_LIMITS;
  const raw = env.VOICE_DISPATCH_CONCURRENCY;
  const parsed = raw == null || raw.trim() === "" ? NaN : Number(raw);
  const value = Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Runs `fn` after every earlier call with the same key has settled (one at a
 * time per key, keys independent). Errors reach the caller, not the next one.
 */
function createKeyedSerializer() {
  const tails = new Map<string, Promise<void>>();
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => done);
    tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/**
 * Dispatches due items created by voice campaigns. Call flows use their own
 * sequential runner; this worker covers the regular call_queue, including
 * scheduled campaigns that previously stayed at audio_ready indefinitely.
 * Up to VOICE_DISPATCH_CONCURRENCY items are in flight at once.
 */
export async function runVoiceQueueDispatcher(limit = 200, callQueueId?: string) {
  const now = new Date().toISOString();
  let query = supabaseAdmin
    .from("call_queue")
    .select(
      "id,tenant_id,lead_id,script_id,voice_asset_id,audio_generation_id,phone_number,audio_url,status,scheduled_at",
    )
    .eq("status", "audio_ready")
    .lte("scheduled_at", now)
    .order("scheduled_at", { ascending: true });
  if (callQueueId) query = query.eq("id", callQueueId);
  // Demo tenants' queue items are never picked up.
  const demoTenantIds = await listDemoTenantIds();
  if (demoTenantIds.length > 0) {
    query = query.not("tenant_id", "in", `(${demoTenantIds.join(",")})`);
  }
  const { data: queue, error } = await query.limit(limit);
  if (error) throw new Error(error.message);

  let dispatched = 0;
  let deferred = 0;
  let failed = 0;
  let insufficientBalance = 0;
  // PG3 final fix I3: houses whose wallet already refused a call this tick.
  // Their remaining items are left untouched (still audio_ready) for a later
  // tick instead of each being refused in turn.
  const noBalanceTenants = new Set<string>();
  let skippedNoBalance = 0;
  // Houses whose provider answered 429 this tick (the account's calls per
  // minute are used up). Their remaining items stay untouched in audio_ready
  // for the next tick instead of each one being refused by the provider.
  const rateLimitedTenants = new Set<string>();
  let skippedRateLimited = 0;
  // Área do Expert: owner of each item (re-scoped per tick; cap pauses only him).
  const expertOwners = await loadExpertQueueOwners((queue ?? []).map((q) => q.id));
  const expertGate = new ExpertVoiceGate();
  let expertCapped = 0;
  let notClaimed = 0;
  let channelDisabled = 0;

  // Items run in a bounded pool (VOICE_DISPATCH_CONCURRENCY). Guards:
  // - Per house, the tick's first item runs alone (a probe) and the house's
  //   other items start only after it settles, so a broke house is refused
  //   once instead of once per free slot. After a refusal no new item of the
  //   house is claimed; items already past the claim may still finish.
  // - Items of the same expert run one at a time. ExpertVoiceGate keeps
  //   per-tick memory (scope cache, `capped`) that only learns of the cap
  //   from a dial result, so concurrent items of one expert could all pass
  //   `admit` before the refusal is seen. Serializing per expert keeps the
  //   gate's serial semantics; the DB reservation stays the hard cap.
  // - Any thrown error (e.g. a demo block) stops new items; the pool lets
  //   every in-flight item settle (each releases its own claim) and only
  //   then rethrows.
  type QueueItem = NonNullable<typeof queue>[number];
  const tenantProbes = new Map<string, Promise<void>>();
  const runPerExpert = createKeyedSerializer();
  let abort: { error: unknown } | null = null;

  const dispatchItem = async (item: QueueItem): Promise<void> => {
    if (abort) return;
    if (noBalanceTenants.has(item.tenant_id)) {
      skippedNoBalance++;
      return;
    }
    if (rateLimitedTenants.has(item.tenant_id)) {
      skippedRateLimited++;
      return;
    }
    // Voice turned off for the house (tenant_channels): the item is
    // cancelled before any claim, dial or reservation; re-enabling the
    // channel never brings it back.
    if (!(await isChannelEnabled(item.tenant_id, "voice"))) {
      const { error: cancelError } = await supabaseAdmin
        .from("call_queue")
        .update({ status: "cancelled", provider_status: "channel_disabled" } as never)
        .eq("id", item.id)
        .eq("status", "audio_ready");
      if (cancelError)
        console.error("[voice-queue] could not cancel an item of a disabled channel", {
          id: item.id,
          error: cancelError.message,
        });
      channelDisabled++;
      return;
    }
    const expertOwner = expertOwners.get(item.id);
    if (expertOwner) {
      // Área do Expert: scope/active check before claiming; never dials a
      // deactivated expert or a lead outside his current scope.
      const admission = await expertGate.admit(item, expertOwner);
      if (admission !== "dial") {
        deferred++;
        return;
      }
    }
    // Re-checked after the awaits above: a refusal (or abort) recorded by a
    // concurrent item meanwhile stops this one before the claim.
    if (abort) return;
    if (noBalanceTenants.has(item.tenant_id)) {
      skippedNoBalance++;
      return;
    }
    if (rateLimitedTenants.has(item.tenant_id)) {
      skippedRateLimited++;
      return;
    }
    // Atomic claim: only the worker whose conditional update moves the row
    // out of audio_ready dials it. The cron and "Disparar agora"
    // (runVoiceQueueDispatcher(1, id)) can select the same row; the loser
    // matches no row and skips it. Every path below that does not dial puts
    // the row back (audio_ready / cancelled / failed) explicitly.
    const { data: claimedRows, error: claimError } = await supabaseAdmin
      .from("call_queue")
      .update({ status: VOICE_QUEUE_CLAIMED_STATUS } as never)
      .eq("id", item.id)
      .eq("status", "audio_ready")
      .select("id");
    if (claimError) {
      console.error("[voice-queue] claim failed", { id: item.id, error: claimError.message });
      return;
    }
    if (!claimedRows || claimedRows.length === 0) {
      notClaimed++;
      return;
    }
    try {
      let phone = item.phone_number ?? "";
      let player: LeadLike | null = null;
      if (item.lead_id) {
        const { data } = await supabaseAdmin
          .from("players")
          .select("*")
          .eq("id", item.lead_id)
          .eq("tenant_id", item.tenant_id)
          .maybeSingle();
        player = data as LeadLike | null;
        if (!phone) phone = player?.telefone ?? "";
      } else if (phone && item.script_id) {
        // Campaign items carry only the phone: the script is rendered for the
        // player behind it (never the FAKE_LEAD preview data).
        player = await findPlayerByPhone(item.tenant_id, phone);
      }
      if (!phone) throw new Error("Telefone do destinatário ausente.");
      const to = normalizeE164BR(phone);
      const policy = await evaluateVoiceContactPolicy(item.tenant_id, to);
      if (!policy.allowed) {
        const revoked = policy.reason === "consent_revoked";
        await supabaseAdmin
          .from("call_queue")
          .update({
            status: revoked ? "cancelled" : "audio_ready",
            provider_status: policy.reason,
            scheduled_at: policy.retryAt ?? new Date(Date.now() + 60 * 60_000).toISOString(),
          } as never)
          .eq("id", item.id);
        deferred++;
        return;
      }

      // Fixed-library assets receive a fresh signed URL at dispatch time, so a
      // campaign scheduled for later does not rely on the URL created at draft time.
      let audioUrl = item.audio_url;
      // PG3: the audio's known duration sizes the wallet reservation; null
      // falls back to VOICE_MAX_CALL_SECONDS inside callInfobipVoice.
      let maxSeconds: number | null = null;
      if (item.voice_asset_id) {
        const { data: asset } = await supabaseAdmin
          .from("journey_voice_assets")
          .select("storage_path,is_archived,duration_seconds")
          .eq("id", item.voice_asset_id)
          .eq("tenant_id", item.tenant_id)
          .maybeSingle();
        if (!asset || asset.is_archived)
          throw new Error("Áudio da biblioteca não está disponível.");
        const { data: signed, error: signError } = await supabaseAdmin.storage
          .from("call-audios")
          .createSignedUrl(asset.storage_path, 60 * 60);
        if (signError || !signed?.signedUrl)
          throw new Error("Não foi possível preparar o áudio para a ligação.");
        audioUrl = signed.signedUrl;
        maxSeconds = positiveSeconds(asset.duration_seconds);
      }
      if (maxSeconds == null && item.audio_generation_id) {
        maxSeconds = await audioGenerationSeconds(
          supabaseAdmin,
          item.tenant_id,
          item.audio_generation_id,
        );
      }
      let content: Parameters<typeof callInfobipVoice>[1];
      let renderedText: string | null = null;
      if (item.script_id) {
        const { data: script } = await supabaseAdmin
          .from("call_scripts")
          .select("content")
          .eq("id", item.script_id)
          .eq("tenant_id", item.tenant_id)
          .maybeSingle();
        if (!script?.content) throw new Error("Script de voz não encontrado.");
        const { currency } = await loadHouseLinks(item.tenant_id);
        // No player (external number): neutral fallbacks ("amigo"), not FAKE_LEAD.
        renderedText = renderCallScript(script.content, player ?? {}, currency);
        content = { type: "tts", text: renderedText, language: "pt" };
      } else {
        if (!audioUrl) throw new Error("Áudio da ligação não está pronto.");
        content = { type: "audio", audioUrl };
      }

      // Billing key per queue item: the wallet reference is `voice:<queue id>`
      // (a refunded attempt moves to `:1`, `:2`...), so a duplicate dispatch
      // of the same item can never reserve twice. Each dial keeps its own
      // fresh correlation (no idempotencyKey): a manually re-queued item that
      // failed before must dial again, not match its old call_history row.
      const result = await callInfobipVoice(to, content, {
        tenantId: item.tenant_id,
        maxSeconds,
        ...(expertOwner ? { expertId: expertOwner.expertId } : {}),
        billingKey: voiceQueueBillingKey(item.id),
      });
      const outcome = classifyVoiceDispatchResult(result);
      if (expertOwner && (outcome === "expert_cap" || outcome === "expert_inactive")) {
        // Never dialed, nothing reserved; only this expert's items stop.
        expertCapped++;
        await (outcome === "expert_cap"
          ? expertGate.onCapReached(item.tenant_id, expertOwner.expertId)
          : expertGate.cancelExpertItems(
              item.tenant_id,
              expertOwner.expertId,
              "Expert desativado",
              "expert_inactive",
            ));
        // The claimed row (status 'calling') follows the expert's other items.
        const { error: releaseError } = await supabaseAdmin
          .from("call_queue")
          .update(
            (outcome === "expert_cap"
              ? { status: "paused", provider_status: "teto_expert" }
              : { status: "cancelled", provider_status: "expert_inactive" }) as never,
          )
          .eq("id", item.id)
          .eq("status", VOICE_QUEUE_CLAIMED_STATUS);
        if (releaseError)
          console.error("[voice-queue] could not release a claimed expert item", {
            id: item.id,
            error: releaseError.message,
          });
        return;
      }
      if (outcome === "channel_disabled") {
        // Turned off between the check above and the dial: never dialed.
        channelDisabled++;
        await supabaseAdmin
          .from("call_queue")
          .update({ status: "cancelled", provider_status: "channel_disabled" } as never)
          .eq("id", item.id)
          .eq("status", VOICE_QUEUE_CLAIMED_STATUS);
        return;
      }
      if (outcome === "insufficient_balance") {
        // No call was placed and nothing was reserved. Never failed for lack
        // of balance and no attempt consumed: every due audio_ready item of
        // this house stays ready but moves 15 min out, in one update, so a
        // broke house holding the oldest items never fills the head of this
        // select (order by scheduled_at, limit) and starves other houses
        // (Ruling final-2). Dialed on a later tick once there is balance.
        insufficientBalance++;
        noBalanceTenants.add(item.tenant_id);
        // This item was claimed: back to audio_ready with the others.
        await supabaseAdmin
          .from("call_queue")
          .update({
            status: "audio_ready",
            provider_status: "saldo_insuficiente",
            scheduled_at: new Date(Date.now() + VOICE_NO_BALANCE_RETRY_MS).toISOString(),
          } as never)
          .eq("id", item.id)
          .eq("status", VOICE_QUEUE_CLAIMED_STATUS);
        const { error: pushError } = await supabaseAdmin
          .from("call_queue")
          .update({
            provider_status: "saldo_insuficiente",
            scheduled_at: new Date(Date.now() + VOICE_NO_BALANCE_RETRY_MS).toISOString(),
          } as never)
          .eq("tenant_id", item.tenant_id)
          .eq("status", "audio_ready")
          .lte("scheduled_at", now);
        if (pushError) {
          console.error("[voice-queue] could not push a house's items without balance", {
            tenantId: item.tenant_id,
            error: pushError.message,
          });
        }
        return;
      }
      if (outcome === "owned_account_busy") {
        // Never dialed nor reserved, no history row: back to the queue shortly.
        await supabaseAdmin
          .from("call_queue")
          .update({
            status: "audio_ready",
            provider_status: "conta_propria_ocupada",
            scheduled_at: new Date(Date.now() + VOICE_OWNED_ACCOUNT_BUSY_RETRY_MS).toISOString(),
          } as never)
          .eq("id", item.id)
          .eq("status", VOICE_QUEUE_CLAIMED_STATUS);
        deferred++;
        return;
      }
      if (outcome === "transient") {
        // 429 = the account's calls per minute are used up, not an outage:
        // the house stops for this tick and the item comes back on the next
        // one. Anything else transient waits 5 minutes, as before.
        const rateLimited = result.status === 429;
        if (rateLimited) rateLimitedTenants.add(item.tenant_id);
        await supabaseAdmin
          .from("call_queue")
          .update({
            status: "audio_ready",
            provider_status: "provider_unavailable",
            provider_response: result.body as never,
            provider_request_id: result.idempotencyKey,
            scheduled_at: new Date(
              Date.now() + (rateLimited ? VOICE_RATE_LIMITED_RETRY_MS : 5 * 60_000),
            ).toISOString(),
          } as never)
          .eq("id", item.id);
        deferred++;
        return;
      }

      const { error: historyInsertError } = await supabaseAdmin.from("call_history").insert({
        tenant_id: item.tenant_id,
        lead_id: item.lead_id ?? player?.id ?? null,
        script_id: item.script_id,
        call_queue_id: item.id,
        audio_url: audioUrl,
        rendered_text: renderedText,
        to_phone: to,
        status: result.ok ? "pending" : "failed",
        provider: "infobip",
        provider_call_id: result.providerCallId ?? result.idempotencyKey,
        provider_response: {
          ...(result.body && typeof result.body === "object" && !Array.isArray(result.body)
            ? result.body
            : {}),
          correlation_id: result.idempotencyKey,
          cml:
            content.type === "tts"
              ? { type: "say", text: content.text, language: content.language ?? "pt" }
              : undefined,
        } as never,
        provider_status_code: result.status,
        error_message: result.ok ? null : JSON.stringify(result.body).slice(0, 1000),
        billing_reference_id: result.billing?.referenceId ?? null,
        provider_account_id: result.providerAccountId ?? null,
      } as never);
      if (historyInsertError) logCallHistoryInsertError("queue", historyInsertError, result);
      await supabaseAdmin
        .from("call_queue")
        .update({
          status: result.ok ? "waiting_provider" : "failed",
          provider_status: result.ok ? "sent" : `error_${result.status}`,
          provider_response: result.body as never,
          provider_request_id: result.idempotencyKey,
          audio_url: audioUrl,
        } as never)
        .eq("id", item.id);
      if (result.ok) dispatched++;
      else failed++;
    } catch (cause) {
      // A demo block is not a dispatch failure and is never recorded: no
      // call_history row, and the item is not marked failed/sent.
      if (isDemoBlockedError(cause)) {
        // Release the claim untouched (still not dialed, not failed).
        await supabaseAdmin
          .from("call_queue")
          .update({ status: "audio_ready" } as never)
          .eq("id", item.id)
          .eq("status", VOICE_QUEUE_CLAIMED_STATUS);
        throw cause;
      }
      failed++;
      await supabaseAdmin
        .from("call_queue")
        .update({
          status: "failed",
          provider_status: "dispatch_error",
          provider_response: {
            error: cause instanceof Error ? cause.message : String(cause),
          } as never,
        } as never)
        .eq("id", item.id);
    }
  };

  const runItem = async (item: QueueItem): Promise<void> => {
    const owner = expertOwners.get(item.id);
    const run = () =>
      owner ? runPerExpert(owner.expertId, () => dispatchItem(item)) : dispatchItem(item);
    const probe = tenantProbes.get(item.tenant_id);
    if (probe) {
      await probe;
      return run();
    }
    let settle!: () => void;
    tenantProbes.set(item.tenant_id, new Promise<void>((resolve) => (settle = resolve)));
    try {
      await run();
    } finally {
      settle();
    }
  };

  const items = queue ?? [];
  let nextIndex = 0;
  await runBoundedPool<QueueItem>({
    concurrency: resolveVoiceDispatchConcurrency(),
    next: async () => (abort || nextIndex >= items.length ? null : items[nextIndex++]),
    handle: async (item) => {
      try {
        await runItem(item);
      } catch (error) {
        abort ??= { error };
      }
    },
  });
  // Every started item has settled here (claims released), so no row is
  // left in the claimed status by the abort.
  if (abort) throw (abort as { error: unknown }).error;

  return {
    due: queue?.length ?? 0,
    dispatched,
    deferred,
    failed,
    insufficientBalance,
    skippedNoBalance,
    skippedRateLimited,
    expertCapped,
    notClaimed,
    channelDisabled,
  };
}
