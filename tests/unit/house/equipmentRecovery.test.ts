import { afterEach, describe, expect, it, vi } from "vitest";
import { checkEquipmentCommand, sendEquipmentCommand, UnconfirmedCommand } from "@/features/assets/equipmentControlClient";
import { HeadsetEquipmentCommands } from "@/house/xr/equipment";
import type { HaControlEntity } from "@/domain/haControl";

const entity = { registryId: "stable-control", name: "Fixture switch" } as HaControlEntity;
const command = { type: "turn_off" } as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("equipment receipt recovery", () => {
  it("uses the original UUID and never repeats a POST when its response was lost", async () => {
    const commands = new HeadsetEquipmentCommands("user");
    let id = "";
    let sent = 0;
    let match = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("x-vh-control-account")).toBe("user");
      if (init.method === "POST") {
        id = JSON.parse(String(init.body)).requestId;
        sent++;
        throw new Error("reply lost");
      }
      expect(url).toBe("/api/equipment/unit/controls/requests/" + id);
      return Response.json({ commandId: "id", requestId: id, registryId: match ? entity.registryId : "other", status: "sent" });
    }));
    const submit = () => commands.send("unit", entity, command, async () => true);
    expect(await submit()).toBe(false);
    const original = commands.receipts("unit")!.get(entity.registryId)!;
    expect(original.unknown?.requestId).toBe(id);
    expect(await submit()).toBe(false);
    match = true;
    await commands.resolve("unit", entity.registryId, original, false);
    expect(original.unknown).toBeUndefined();
    expect(original.message).toMatch(/Sent to Home Assistant/);
    expect(sent).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    commands.dispose();
  });

  it.each([
    ["failed", "ha_rejected", /rejected/],
    ["expired", null, /expired/],
    ["failed", "ha_timeout", /did not confirm/],
    ["failed", "result_unknown", /did not confirm/],
  ] as const)("keeps %s / %s distinct from success", async (status, error, message) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      commandId: "command", requestId: "nonce", registryId: entity.registryId, status, error,
    })));
    const result = checkEquipmentCommand("/controls", entity.registryId, "nonce", () => true);
    await expect(result).rejects.toThrow(message);
    if (error === "ha_timeout" || error === "result_unknown") {
      await expect(result).rejects.toMatchObject({ terminal: true });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not accept an unrelated or partial success receipt", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ status: "sent" })));
    await expect(checkEquipmentCommand("/controls", "unit", "nonce", () => true)).rejects.toBeInstanceOf(UnconfirmedCommand);
  });

  it("stops polling as soon as the session closes", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ commandId: "id", status: "queued" })));
    const pending = sendEquipmentCommand("/controls", entity.registryId, command, () => true, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await pending;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
