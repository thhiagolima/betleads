// Corpo do envio de voz em massa ("Disparar agora"), só do servidor.
// Fica fora de calls.functions.ts porque aquele arquivo também entra no
// bundle do navegador: uma função exportada fora de um handler arrastaria
// calls.server.ts (node:crypto) para o client e quebraria o build.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { runVoiceQueueDispatcher, VOICE_INSUFFICIENT_BALANCE_MESSAGE } from "./calls.server";
import { resolveOperationalTenantId } from "./tenant-access.server";
import { assertChannelEnabled } from "./tenant-channels.server";
import type { BulkDispatchCallsInput } from "./calls.functions";
import {
  createVoiceCampaign,
  isVoiceCampaignCancelled,
  setVoiceCampaignStatus,
} from "./voice-campaigns.server";

/** Targets left out after the house ran out of balance in "Disparar agora". */
const VOICE_NOT_ATTEMPTED_MESSAGE = "Não tentado: saldo insuficiente";
/** Targets left out because the campaign was cancelled during "Disparar agora". */
export const VOICE_CAMPAIGN_CANCELLED_MESSAGE = "Não tentado: campanha cancelada";
/** "Disparar agora" dials up to this many targets inside the request; more are queued. */
export const VOICE_DISPATCH_NOW_INLINE = 200;
/** Rows per call_queue insert of a queued bulk send. */
export const CALL_QUEUE_INSERT_CHUNK = 500;

/** Body of `bulkDispatchCalls` (the `*For` convention keeps it unit testable). */
export async function bulkDispatchCallsFor(
  supabase: SupabaseClient<Database>,
  data: BulkDispatchCallsInput,
  options: { userId?: string | null } = {},
) {
  const tenantId = await resolveOperationalTenantId(supabase);
  await assertChannelEnabled(tenantId, "voice");
  const scheduledAt = data.scheduled_at ? new Date(data.scheduled_at) : null;
  if (scheduledAt && !Number.isFinite(scheduledAt.getTime())) {
    throw new Error("Data de agendamento de voz inválida.");
  }
  const isScheduled = Boolean(scheduledAt && scheduledAt.getTime() > Date.now());
  let fixedAudioUrl: string | null = null;
  if (data.asset_id) {
    const { data: asset, error: assetError } = await (supabaseAdmin as any)
      .from("journey_voice_assets")
      .select("storage_path, is_archived")
      .eq("id", data.asset_id)
      .eq("tenant_id", tenantId)
      .single();
    if (assetError || !asset || asset.is_archived)
      throw new Error("Áudio fixo não está disponível na biblioteca.");
    const { data: signed, error: signedError } = await supabaseAdmin.storage
      .from("call-audios")
      .createSignedUrl(asset.storage_path, 3600);
    if (signedError || !signed?.signedUrl)
      throw new Error(signedError?.message ?? "Não foi possível preparar o áudio fixo.");
    fixedAudioUrl = signed.signedUrl;
  }

  // The list may come in parts (voice-dispatch-parts.ts): this call carries
  // the first part and `total_targets` the size of the whole list. The
  // campaign is sized for the whole list and its items are held until the
  // last part arrives (appendVoiceCampaignTargetsFor), so a list that never
  // completes is never dialed.
  const totalTargets = Math.max(data.total_targets ?? 0, data.targets.length);
  const inParts = totalTargets > data.targets.length;

  // V1-03: every send is a `voice_campaigns` row and each of its queue items
  // points at it. Created first: when it fails, no queue item (no dial) exists.
  const campaignId = await createVoiceCampaign(supabase, {
    tenantId,
    name:
      data.campaign_name?.trim() || (totalTargets > 1 ? "Campanha de voz" : "Ligação por voz"),
    scriptId: data.script_id ?? null,
    assetId: data.asset_id ?? null,
    scheduledAt: scheduledAt?.toISOString() ?? new Date().toISOString(),
    recipientCount: totalTargets,
    createdBy: options.userId ?? null,
    status: isScheduled ? "scheduled" : "sending",
  });
  const campaignLink = { voice_campaign_id: campaignId, dispatch_mode: "cml" as const };

  // Scheduled, sent in parts, or too many to dial inside this request: every
  // target goes to the queue in chunked inserts and the per-minute voice
  // dispatcher dials them (it re-signs a library audio per call, so a long
  // queue never plays an expired URL). No cap on the list size.
  if (isScheduled || inParts || data.targets.length > VOICE_DISPATCH_NOW_INLINE) {
    await queueVoiceTargets(supabase, {
      campaignId,
      targets: data.targets,
      scriptId: data.script_id ?? null,
      assetId: data.asset_id ?? null,
      triggerName: data.campaign_name ?? null,
      scheduledAt: scheduledAt?.toISOString() ?? new Date().toISOString(),
      audioUrl: fixedAudioUrl,
      held: inParts,
    });
    console.log(
      `[calls] bulk dispatch queued: part=${data.targets.length} total=${totalTargets} scheduled=${isScheduled}`,
    );
    return {
      total: totalTargets,
      queued: 0,
      pending: totalTargets,
      failed: 0,
      notAttempted: 0,
      campaignCancelled: 0,
      scheduled: isScheduled,
      voiceCampaignId: campaignId,
      /** Everything went to the queue; the dispatcher dials it (nothing failed or retried). */
      enfileirado: true as const,
      results: [],
    };
  }

  const results: Array<{
    ok: boolean;
    lead_id: string | null;
    phone: string | null;
    error?: string;
    not_attempted?: boolean;
  }> = [];
  let queued = 0;
  let pending = 0;
  let failed = 0;
  let notAttempted = 0;
  /** Targets skipped because the campaign was cancelled meanwhile. */
  let campaignCancelled = 0;
  /** Queue items this run created; none means the campaign never started. */
  let inserted = 0;

  // The campaign was cancelled (hub "Cancelar"): nothing else is inserted or
  // dialed; calls already handed to the provider are not undone.
  const skipRest = (from: number) => {
    for (const rest of data.targets.slice(from)) {
      campaignCancelled += 1;
      results.push({
        ok: false,
        lead_id: rest.lead_id ?? null,
        phone: rest.phone_number ?? null,
        error: VOICE_CAMPAIGN_CANCELLED_MESSAGE,
        not_attempted: true,
      });
    }
  };

  for (let index = 0; index < data.targets.length; index++) {
    const target = data.targets[index];
    if (await isVoiceCampaignCancelled(supabase, campaignId, tenantId)) {
      skipRest(index);
      break;
    }
    let queueId: string | null = null;
    try {
      // 1. cria item na fila
      const { data: q, error: qErr } = await supabase
        .from("call_queue")
        .insert({
          lead_id: target.lead_id ?? null,
          script_id: data.script_id ?? null,
          voice_asset_id: data.asset_id ?? null,
          trigger_name: data.campaign_name ?? null,
          phone_number: target.phone_number ?? null,
          scheduled_at: scheduledAt?.toISOString() ?? new Date().toISOString(),
          status: "pending_audio",
          ...campaignLink,
        })
        .select("id")
        .single();
      if (qErr) throw new Error(qErr.message);
      queueId = q.id;
      inserted += 1;

      // Scripts são sintetizados pela Infobip quando a chamada é atendida.
      // Arquivos da biblioteca continuam usando URL assinada e a ação CML `play`.
      // Only from pending_audio: an item the campaign cancel already
      // cancelled is never revived (nor dialed).
      const { data: ready, error: readyErr } = await supabase
        .from("call_queue")
        .update({
          status: "audio_ready",
          audio_generation_id: null,
          audio_url: fixedAudioUrl,
        })
        .eq("id", q.id)
        .eq("status", "pending_audio")
        .select("id");
      if (readyErr) throw new Error(readyErr.message);
      if ((ready ?? []).length === 0) {
        queueId = null;
        skipRest(index);
        break;
      }

      // 4. dispara
      const dispatchResult = await runVoiceQueueDispatcher(1, q.id);
      if (dispatchResult.insufficientBalance > 0) {
        // The queue dispatcher keeps a refused item ready (pushed 15 min),
        // but a "Disparar agora" call must never be dialed by surprise after
        // a later top-up (Ruling final-2): only here it is failed with
        // saldo_insuficiente. Scheduled queue items keep waiting.
        const { error: failError } = await supabase
          .from("call_queue")
          .update({
            status: "failed",
            provider_status: "saldo_insuficiente",
            provider_response: { error: VOICE_INSUFFICIENT_BALANCE_MESSAGE } as any,
          } as any)
          .eq("id", q.id);
        if (failError) {
          console.error("[calls] could not fail a dispatch-now item without balance", {
            queueId: q.id,
            error: failError.message,
          });
        }
        failed += 1;
        results.push({
          ok: false,
          lead_id: target.lead_id ?? null,
          phone: target.phone_number ?? null,
          error: VOICE_INSUFFICIENT_BALANCE_MESSAGE,
        });
        // PG3: the house's wallet is empty, so every next target would be
        // refused too. Stop here; the rest is reported, never queued.
        for (const rest of data.targets.slice(index + 1)) {
          notAttempted += 1;
          results.push({
            ok: false,
            lead_id: rest.lead_id ?? null,
            phone: rest.phone_number ?? null,
            error: VOICE_NOT_ATTEMPTED_MESSAGE,
            not_attempted: true,
          });
        }
        break;
      }
      if (dispatchResult.failed > 0) {
        throw new Error(
          "Não foi possível concluir o envio de voz. Consulte o histórico para os detalhes.",
        );
      }
      if (dispatchResult.deferred > 0) {
        pending += 1;
        results.push({
          ok: true,
          lead_id: target.lead_id ?? null,
          phone: target.phone_number ?? null,
          error: "Ligação adiada pela política de contato ou disponibilidade do provedor.",
        });
      } else {
        queued += 1;
        results.push({
          ok: true,
          lead_id: target.lead_id ?? null,
          phone: target.phone_number ?? null,
        });
      }
    } catch (err) {
      failed += 1;
      const msg = err instanceof Error ? err.message : String(err);
      // Registra a falha no item criado para que a fila não o apresente
      // como se estivesse aguardando o provedor.
      if (queueId) {
        await supabase
          .from("call_queue")
          .update({
            status: "failed",
            provider_status: "dispatch_preparation_failed",
            provider_response: { stage: "dispatch_preparation", error: msg } as any,
          } as any)
          .eq("id", queueId)
          .neq("status", "cancelled");
      }
      results.push({
        ok: false,
        lead_id: target.lead_id ?? null,
        phone: target.phone_number ?? null,
        error: msg,
      });
    }
  }

  // Nothing reached the queue (every insert failed, or the campaign was
  // cancelled before the first one): close the campaign like the queued path
  // does, so the hub never shows it "enviando".
  if (inserted === 0) await setVoiceCampaignStatus(supabase, campaignId, "cancelled");

  console.log(
    `[calls] bulk dispatch: total=${data.targets.length} ok=${queued} fail=${failed} not_attempted=${notAttempted} campaign_cancelled=${campaignCancelled}`,
  );
  return {
    total: data.targets.length,
    queued,
    pending,
    failed,
    notAttempted,
    campaignCancelled,
    scheduled: isScheduled,
    voiceCampaignId: campaignId,
    results,
  };
}

/** provider_status of the items of a list still arriving in parts (held, never dialed). */
export const VOICE_LIST_IN_TRANSIT = "lista_em_envio";

/**
 * Queues one part of a campaign's targets in chunked inserts. `held` items
 * wait as `paused` + VOICE_LIST_IN_TRANSIT until the last part releases them.
 * A failed insert stops every item of the campaign nobody claimed yet and
 * cancels the campaign: a half-queued list is never dialed.
 */
async function queueVoiceTargets(
  supabase: SupabaseClient<Database>,
  input: {
    campaignId: string;
    targets: Array<{ lead_id?: string | null; phone_number?: string | null }>;
    scriptId: string | null;
    assetId: string | null;
    triggerName: string | null;
    scheduledAt: string;
    audioUrl: string | null;
    held: boolean;
  },
) {
  const items = input.targets.map((target) => ({
    lead_id: target.lead_id ?? null,
    script_id: input.scriptId,
    voice_asset_id: input.assetId,
    trigger_name: input.triggerName,
    phone_number: target.phone_number ?? null,
    scheduled_at: input.scheduledAt,
    status: input.held ? ("paused" as const) : ("audio_ready" as const),
    provider_status: input.held ? VOICE_LIST_IN_TRANSIT : null,
    audio_generation_id: null,
    audio_url: input.audioUrl,
    voice_campaign_id: input.campaignId,
    dispatch_mode: "cml" as const,
  }));
  for (let i = 0; i < items.length; i += CALL_QUEUE_INSERT_CHUNK) {
    const { error } = await supabase
      .from("call_queue")
      .insert(items.slice(i, i + CALL_QUEUE_INSERT_CHUNK));
    if (error) {
      const { error: stopError } = await supabase
        .from("call_queue")
        .update({ status: "cancelled", provider_status: "campaign_insert_failed" })
        .eq("voice_campaign_id", input.campaignId)
        .in("status", ["audio_ready", "paused"]);
      if (stopError) {
        console.error("[calls] could not stop a half-queued voice campaign", {
          campaignId: input.campaignId,
          error: stopError.message,
        });
      }
      await setVoiceCampaignStatus(supabase, input.campaignId, "cancelled");
      throw new Error(error.message);
    }
  }
}

export type AppendVoiceCampaignTargetsInput = {
  voice_campaign_id: string;
  targets: Array<{ lead_id?: string | null; phone_number?: string | null }>;
  /** Last part: every held item of the campaign is released to the dispatcher. */
  final: boolean;
};

/**
 * Next part of a list started by `bulkDispatchCallsFor` with `total_targets`.
 * Only the active house's own campaign, still sending or scheduled (a
 * campaign cancelled meanwhile takes no more targets). The last part moves
 * every held item to audio_ready in one update.
 */
export async function appendVoiceCampaignTargetsFor(
  supabase: SupabaseClient<Database>,
  data: AppendVoiceCampaignTargetsInput,
) {
  const tenantId = await resolveOperationalTenantId(supabase);
  await assertChannelEnabled(tenantId, "voice");
  const { data: campaign, error } = await supabase
    .from("voice_campaigns")
    .select("id, status, name, script_id, voice_asset_id, scheduled_at")
    .eq("id", data.voice_campaign_id)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!campaign) throw new Error("Campanha de voz não encontrada.");
  if (campaign.status !== "sending" && campaign.status !== "scheduled") {
    throw new Error("A campanha de voz foi cancelada ou já terminou; a lista não foi completada.");
  }

  if (data.targets.length > 0) {
    await queueVoiceTargets(supabase, {
      campaignId: campaign.id,
      targets: data.targets,
      scriptId: campaign.script_id,
      assetId: campaign.voice_asset_id,
      triggerName: campaign.name,
      scheduledAt: campaign.scheduled_at ?? new Date().toISOString(),
      // A library audio is signed again at dispatch (runVoiceQueueDispatcher).
      audioUrl: null,
      held: true,
    });
  }

  let released = 0;
  if (data.final) {
    const { data: rows, error: releaseError } = await supabase
      .from("call_queue")
      .update({ status: "audio_ready", provider_status: null })
      .eq("voice_campaign_id", campaign.id)
      .eq("status", "paused")
      .eq("provider_status", VOICE_LIST_IN_TRANSIT)
      .select("id");
    if (releaseError) throw new Error(releaseError.message);
    released = (rows ?? []).length;
  }
  return { added: data.targets.length, released, voiceCampaignId: campaign.id };
}
