import { describe, expect, it } from "vitest";
import {
  chooseReading, confirmedRoom, importChunks, needsReview, saveChunks, suggestedCategory, type PickedDevice,
} from "@/app/(app)/settings/home-assistant/importBatch";
import type { BrowserDevice, BrowserEntity } from "@/app/(app)/settings/home-assistant/RegistryBrowser";

function pick(index: number): PickedDevice {
  return {
    device: { deviceId: `device${index}`, reviewKey: `key${index}`, name: "Similar names", entryType: null,
      suggestedLocationSource: "confirmed", suggestedLocationId: "room" } as BrowserDevice,
    category: "electrical", readings: [],
  };
}

function reading(domain: string, registryId: string) {
  return { domain, registryId, entityId: domain + "." + registryId } as BrowserEntity;
}

describe("reviewing Home Assistant devices", () => {
  it("uses the reviewed category and only explicit readings even when names repeat", () => {
    const row = pick(1);
    const first = reading("light", "a"), second = reading("light", "b");
    expect(suggestedCategory(row.device, [first])).toBe("electrical");
    const one = chooseReading(row, first, "primary");
    const two = chooseReading(one, second, "primary");
    expect(two.readings.map(entry => entry.address)).toEqual(["light.b"]);
    expect(chooseReading(two, second, null).readings).toEqual([]);
    const [part] = importChunks("owner", [two, pick(2)], "run");
    expect(part!.input.devices).toEqual([
      { deviceId: "device1", deviceKey: "key1", category: "electrical", mappedLocationId: "room",
        entities: [{ registryId: "b", role: "primary" }] },
      { deviceId: "device2", deviceKey: "key2", category: "electrical", mappedLocationId: "room", entities: [] },
    ]);
  });

  it("distinguishes hidden selections from changed hardware and ignores unconfirmed locations", () => {
    const row = pick(1);
    expect(needsReview(row, undefined)).toBe(false);
    expect(needsReview(row, { ...row.device, reviewKey: "other" })).toBe(true);
    expect(needsReview(row, { ...row.device, suggestedLocationSource: "suggested" })).toBe(true);
    expect(needsReview(row, { ...row.device, ignored: true })).toBe(true);
    const service = { ...row.device, entryType: "service" };
    expect(confirmedRoom(service)).toBeNull();
    expect(suggestedCategory(service, [reading("light", "a")])).toBe("software");
    expect(suggestedCategory(row.device, [reading("light", "a"), reading("fan", "b")])).toBe("appliance");
    expect(suggestedCategory(row.device, [{ ...reading("climate", "c"), ignored: true }])).toBe("appliance");
  });

  it("confirms only the interrupted chunk before starting later ones, without counting a changed device twice", async () => {
    const chunks = importChunks("owner", Array.from({ length: 102 }, (_, i) => pick(i)), "example-run");
    const keys: string[] = [];
    const first = await saveChunks(chunks, async input => {
      keys.push(input.idempotencyKey);
      if (keys.length > 1) throw new Error("response interrupted");
      return { ok: true, data: { createdCount: 48, skipped: [
        { deviceId: "device0", reason: "ha_import_changed" },
        { deviceId: "device1", reason: "already_linked" },
      ] } };
    }, () => {});
    expect(first.remaining).toHaveLength(53);
    expect(first.remaining[0]?.changed).toBe(true);
    expect(first.uncertain).toHaveLength(2);
    const again = await saveChunks(first.uncertain!, async input => {
      keys.push(input.idempotencyKey);
      return { ok: true, data: { createdCount: input.devices.length, skipped: [] } };
    }, () => {}, first);
    expect(keys).toEqual(["bulk-example-run-0", "bulk-example-run-1", "bulk-example-run-1", "bulk-example-run-2"]);
    expect(again.created).toBe(100);
    expect(again.remaining).toEqual([{ ...pick(0), changed: true }]);
    expect(again.skipped).toEqual([{ device: pick(1).device, reason: "already_linked" }]);
    expect(again.uncertain).toBeUndefined();
  });

  it("keeps all uncommitted choices editable after a definite refusal", async () => {
    const rows = [chooseReading(pick(1), reading("sensor", "selected"), "power"), pick(2)];
    const outcome = await saveChunks(importChunks("owner", rows, "run"), async () =>
      ({ ok: false, error: "entity_device_mismatch" }), () => {});
    expect(outcome).toEqual({ created: 0, remaining: rows, skipped: [], failure: "entity_device_mismatch" });
  });
});
