import { describe, expect, it, vi } from "vitest";
import { dispatchVoiceInParts, VOICE_PARTS_FAILED_MESSAGE } from "./voice-dispatch-parts";

const phones = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ phone_number: `55219${String(i).padStart(8, "0")}` }));

function deps(appendFails?: number) {
  let appends = 0;
  return {
    create: vi.fn(async (data: { targets: unknown[]; total_targets?: number }) => ({
      voiceCampaignId: "c1",
      total: data.total_targets ?? data.targets.length,
    })),
    append: vi.fn(async (_data: { voice_campaign_id: string; targets: unknown[]; final: boolean }) => {
      appends++;
      if (appends === appendFails) throw new Error("413");
      return {};
    }),
    cancel: vi.fn(async () => ({})),
  };
}

describe("dispatchVoiceInParts", () => {
  it("a list that fits in one part goes in one request, as before", async () => {
    const d = deps();
    const result = await dispatchVoiceInParts({ asset_id: "a", targets: phones(10) }, d, 10);
    expect(d.create).toHaveBeenCalledTimes(1);
    expect(d.create.mock.calls[0][0]).not.toHaveProperty("total_targets");
    expect(d.append).not.toHaveBeenCalled();
    expect(result.total).toBe(10);
  });

  it("a large list: first part creates with the total, the last part releases", async () => {
    const d = deps();
    const result = await dispatchVoiceInParts({ asset_id: "a", targets: phones(25) }, d, 10);
    expect(d.create.mock.calls[0][0]).toMatchObject({ total_targets: 25 });
    expect(d.create.mock.calls[0][0].targets).toHaveLength(10);
    expect(d.append.mock.calls.map((c) => [c[0].targets.length, c[0].final])).toEqual([
      [10, false],
      [5, true],
    ]);
    // Every number is sent exactly once, in order.
    const sent = [
      ...d.create.mock.calls[0][0].targets,
      ...d.append.mock.calls.flatMap((c) => c[0].targets),
    ];
    expect(sent).toEqual(phones(25));
    expect(result.total).toBe(25);
    expect(d.cancel).not.toHaveBeenCalled();
  });

  it("an exact multiple ends with a final part (no empty extra request)", async () => {
    const d = deps();
    await dispatchVoiceInParts({ asset_id: "a", targets: phones(20) }, d, 10);
    expect(d.append.mock.calls.map((c) => [c[0].targets.length, c[0].final])).toEqual([
      [10, true],
    ]);
  });

  it("a failed part cancels the campaign and stops", async () => {
    const d = deps(1);
    await expect(
      dispatchVoiceInParts({ asset_id: "a", targets: phones(35) }, d, 10),
    ).rejects.toThrow(VOICE_PARTS_FAILED_MESSAGE);
    expect(d.append).toHaveBeenCalledTimes(1);
    expect(d.cancel).toHaveBeenCalledWith("c1");
  });
});
