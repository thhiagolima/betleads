// Envio de uma lista grande de voz em partes. Uma lista inteira num só POST
// passa de ~1 MB a partir de ~12 mil números e o nginx recusa com 413
// (Sorte Alta, 16.339 números, 22/12). A primeira parte cria a campanha já
// com o total; as partes seguintes entram nela retidas, e a última libera
// tudo para a discagem. Se uma parte falha, a campanha é cancelada antes de
// discar qualquer número.

/** Targets per request: ~90 bytes each (lead_id + phone) keeps a part far below 1 MB. */
export const VOICE_TARGETS_PER_PART = 4000;

export type VoiceTarget = { lead_id?: string | null; phone_number?: string | null };

export type VoicePartsInput = {
  script_id?: string;
  asset_id?: string;
  campaign_name?: string;
  scheduled_at?: string;
  targets: VoiceTarget[];
};

export type VoicePartsDeps<R> = {
  create: (data: VoicePartsInput & { total_targets?: number }) => Promise<R>;
  append: (data: {
    voice_campaign_id: string;
    targets: VoiceTarget[];
    final: boolean;
  }) => Promise<unknown>;
  cancel: (voiceCampaignId: string) => Promise<unknown>;
};

export const VOICE_PARTS_FAILED_MESSAGE =
  "A lista não chegou inteira ao servidor e a campanha foi cancelada antes de qualquer ligação. Tente de novo.";

/**
 * Sends `input` in one request when it fits in a part, else in parts. Returns
 * what the first request returned (sized for the whole list).
 */
export async function dispatchVoiceInParts<R extends { voiceCampaignId?: string | null }>(
  input: VoicePartsInput,
  deps: VoicePartsDeps<R>,
  partSize = VOICE_TARGETS_PER_PART,
): Promise<R> {
  const { targets } = input;
  if (targets.length <= partSize) return deps.create(input);

  const first = await deps.create({
    ...input,
    targets: targets.slice(0, partSize),
    total_targets: targets.length,
  });
  const campaignId = first.voiceCampaignId;
  if (!campaignId) throw new Error(VOICE_PARTS_FAILED_MESSAGE);
  try {
    for (let start = partSize; start < targets.length; start += partSize) {
      await deps.append({
        voice_campaign_id: campaignId,
        targets: targets.slice(start, start + partSize),
        final: start + partSize >= targets.length,
      });
    }
  } catch (error) {
    await deps.cancel(campaignId).catch(() => undefined);
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    throw new Error(`${VOICE_PARTS_FAILED_MESSAGE}${detail}`);
  }
  return first;
}
