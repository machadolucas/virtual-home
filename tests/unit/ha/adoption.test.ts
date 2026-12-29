import { describe, expect, it, vi } from "vitest";
import { primaryHardwareReading } from "@/server/queries/ha/adoption";

vi.mock("server-only", () => ({}));

const reading = {
  platform: "mqtt", domain: "sensor", deviceClass: null, originalClass: "temperature",
  disabledBy: null, hiddenBy: null, ignored: null, category: null,
  liveState: "0", liveRestored: false, liveAtMs: 200,
};

describe("guided equipment evidence", () => {
  it("accepts live physical readings even when zero or off, without inferring any link roles", () => {
    expect(primaryHardwareReading(reading)).toBe(true);
    expect(primaryHardwareReading({ ...reading, domain: "light", originalClass: null, liveState: "off" })).toBe(true);
    expect(primaryHardwareReading({ ...reading, domain: "binary_sensor", deviceClass: "door", liveState: "off" })).toBe(true);
  });

  it.each([
    { liveAtMs: null }, { liveRestored: true }, { liveState: null }, { liveState: " unknown " },
    { liveState: "unavailable" }, { liveState: " " }, { hiddenBy: "user" }, { disabledBy: "integration" },
    { ignored: true }, { category: "diagnostic" }, { category: "config", domain: "switch" },
    { platform: "unifi" }, { platform: "mobile_app" }, { platform: "template" }, { platform: null },
    { domain: "update" }, { domain: "device_tracker" }, { domain: "button" }, { domain: "weather" },
    { deviceClass: "timestamp" }, { deviceClass: "battery" }, { domain: "binary_sensor", deviceClass: "connectivity" },
  ])("excludes %o from the shortcut", patch => {
    expect(primaryHardwareReading({ ...reading, ...patch })).toBe(false);
  });
});
