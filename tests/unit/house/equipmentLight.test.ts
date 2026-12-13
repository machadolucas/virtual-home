import { describe, expect, it } from "vitest";
import {
  aimFromTarget,
  DEFAULT_LIGHT_COLOR_KELVIN,
  defaultLightAim,
  directionFromAim,
  isLightEntity,
  isSpotlightSymbol,
  lightAppearance,
  lightDirection,
  lightSourceOffset,
  lightSourcePosition,
} from "@/house/model/equipmentLight";
import { PHYSICAL_LIGHT_SOURCE_OFFSET } from "@/house/model/equipmentDimensions";
import { fixtureLightOptics, type ModelLightProfile } from "@/house/model/lightProfiles";
import { symbolGeometry, type PlacementSymbol } from "@/house/scene/symbols";

function expectDirection(actual: readonly number[], expected: readonly number[]): void {
  expect(actual).toHaveLength(3);
  for (let index = 0; index < 3; index += 1) {
    expect(actual[index]).toBeCloseTo(expected[index]!, 9);
  }
}

describe("Home Assistant light appearance", () => {
  it("recognizes the entity domain rather than inferring a light from equipment category", () => {
    expect(isLightEntity("light.kitchen_pendant")).toBe(true);
    expect(isLightEntity("switch.kitchen_pendant")).toBe(false);
    expect(isLightEntity("light.")).toBe(false);

    expect(lightAppearance({ entityId: "switch.lamp", state: "on" })).toBeNull();
    const uncoloured = lightAppearance({ entityId: "light.lamp", state: "on" });
    const explicitWarm = lightAppearance({
      entityId: "light.lamp",
      state: "on",
      colorTempKelvin: DEFAULT_LIGHT_COLOR_KELVIN,
    });
    expect(uncoloured).toEqual(explicitWarm);
    expect(uncoloured?.color[0]).toBe(1);
    expect(uncoloured?.color[2]).toBeLessThan(uncoloured?.color[1] ?? 0);
  });

  it.each(["off", "unknown", "unavailable"])("does not emit for %s", (state) => {
    expect(lightAppearance({ entityId: "light.desk", state })).toBeNull();
  });

  it("does not emit from disconnected or stale input", () => {
    expect(lightAppearance({ entityId: "light.desk", state: "on", live: false })).toBeNull();
  });

  it("clamps HA brightness to a normalized intensity", () => {
    expect(lightAppearance({ entityId: "light.desk", state: "on", brightness: 0 })?.intensity).toBe(0);
    expect(lightAppearance({ entityId: "light.desk", state: "on", brightness: 128 })?.intensity).toBeCloseTo(
      128 / 255,
      9,
    );
    expect(lightAppearance({ entityId: "light.desk", state: "on", brightness: 999 })?.intensity).toBe(1);
  });

  it("normalizes RGB and gives it precedence over other HA color representations", () => {
    expect(
      lightAppearance({
        entityId: "light.desk",
        state: "on",
        rgbColor: [255, 128, -5],
        hsColor: [120, 100],
        colorTempKelvin: 2_000,
      })?.color,
    ).toEqual([1, 128 / 255, 0]);
  });

  it("converts hue and saturation to normalized RGB", () => {
    expect(
      lightAppearance({ entityId: "light.desk", state: "on", hsColor: [120, 100] })?.color,
    ).toEqual([0, 1, 0]);
    expect(
      lightAppearance({ entityId: "light.desk", state: "on", hsColor: [240, 50] })?.color,
    ).toEqual([0.5, 0.5, 1]);
  });

  it("uses the active color mode when other representations are present", () => {
    const input = {
      entityId: "light.fixture",
      state: "on",
      rgbColor: [255, 0, 0] as const,
      hsColor: [120, 100] as const,
      colorTempKelvin: 4000,
    };
    const white = lightAppearance({ entityId: input.entityId, state: input.state, colorTempKelvin: 4000 });
    expect(lightAppearance({ ...input, colorMode: "color_temp" })).toEqual(white);
    expect(lightAppearance({ ...input, colorMode: "hs" })?.color).toEqual([0, 1, 0]);
    expect(lightAppearance({ ...input, colorMode: "hs" }, false)?.color).toEqual([1, 0, 0]);
  });

  it("prefers HA's normalized XY-to-RGB value and converts XY when it is absent", () => {
    const input = { entityId: "light.fixture", state: "on", colorMode: "xy", xyColor: [0.64, 0.33] as const };
    expect(lightAppearance({ ...input, rgbColor: [255, 8, 0] })?.color).toEqual([1, 8 / 255, 0]);
    const xy = lightAppearance(input)!.color;
    expect(xy[0]).toBeCloseTo(1);
    expect(xy[1]).toBeLessThan(0.01);
    expect(xy[2]).toBeLessThan(0.01);
  });

  it("converts Kelvin and legacy mired color temperatures consistently", () => {
    const kelvin = lightAppearance({
      entityId: "light.desk",
      state: "on",
      colorTempKelvin: 4_000,
    })?.color;
    const mired = lightAppearance({
      entityId: "light.desk",
      state: "on",
      colorTempMireds: 250,
    })?.color;
    expect(mired).toEqual(kelvin);
    expect(kelvin?.[0]).toBe(1);
    expect(kelvin?.[1]).toBeGreaterThan(0.7);
    expect(kelvin?.[2]).toBeLessThan(kelvin?.[1] ?? 0);
  });
});

describe("model-specific light optics", () => {
  const bulb: ModelLightProfile = { source: "model", label: "Example GU10", lumens: 345, peakCandela: 550, beamDeg: 36 };

  it("uses a nominal spot beam at half intensity and retains a diffuse fixture's symbol", () => {
    const spot = fixtureLightOptics(bulb, true, "downlight", null, 1, 0);
    expect(spot.intensity).toBe(55);
    expect(spot.rangeM).toBe(8);
    const lower = Math.cos(spot.angle);
    const upper = Math.cos(spot.angle * (1 - spot.penumbra));
    expect((Math.cos(Math.PI / 10) - lower) / (upper - lower)).toBeCloseTo(0.5);
    expect(fixtureLightOptics(bulb, false, "ceiling_lamp", null, 1, 0).intensity).toBeCloseTo(18 * 345 / 806);
  });

  it("varies white output without changing shadow reach and keeps status lights local", () => {
    const profile: ModelLightProfile = { source: "model", label: "Example bulb", lumens: 806, warmLumens: 570 };
    const warm = fixtureLightOptics(profile, false, "ceiling_lamp", 2700, 1, 0);
    const cool = fixtureLightOptics(profile, false, "ceiling_lamp", 4000, 1, 0);
    expect(warm.intensity / cool.intensity).toBeCloseTo(570 / 806);
    expect(warm.rangeM).toBe(cool.rangeM);
    expect(fixtureLightOptics(profile, false, "ceiling_lamp", null, 1, 0).intensity).toBe(cool.intensity);
    expect(fixtureLightOptics(null, false, "wifi_access_point", null, 1, 0)).toMatchObject({
      intensity: 0.035, rangeM: 0.32,
    });
  });

  it("uses the fixture shape and strip length for controller-only estimates", () => {
    const estimate = (symbol: string, length = 1) =>
      fixtureLightOptics({ source: "estimated" }, isSpotlightSymbol(symbol), symbol, null, length, 0);
    expect(estimate("wall_lamp").intensity).toBeLessThan(estimate("ceiling_lamp").intensity);
    expect(estimate("spike_spot").angle).toBeLessThan(estimate("wall_spot").angle);
    expect(estimate("led_bar_horizontal", 2).intensity).toBeCloseTo(2 * estimate("led_bar_horizontal").intensity);
  });
});

describe("equipment light direction", () => {
  it("classifies every adjustable spot through one shared helper", () => {
    expect(["wall_spot", "floor_spot", "ceiling_spot", "spike_spot", "downlight"].every(isSpotlightSymbol)).toBe(true);
    expect(isSpotlightSymbol("wall_lamp")).toBe(false);
    expect(isSpotlightSymbol(null)).toBe(false);
  });

  it("uses mount-aware defaults for adjustable spots", () => {
    expect(defaultLightAim("downlight")).toEqual({ yawDeg: 0, pitchDeg: -90 });
    expect(defaultLightAim("spike_spot")).toEqual({ yawDeg: 0, pitchDeg: 90 });
    expect(defaultLightAim("ceiling_spot", 30)).toEqual({ yawDeg: 0, pitchDeg: -90 });
    expect(defaultLightAim("wall_spot", 30)).toEqual({ yawDeg: 30, pitchDeg: 0 });
    expect(defaultLightAim("floor_spot", -20)).toEqual({ yawDeg: -20, pitchDeg: -45 });
    expect(defaultLightAim("wall_lamp")).toEqual({ yawDeg: 0, pitchDeg: -90 });
    expectDirection(lightDirection("downlight", null), [0, -1, 0]);
    expectDirection(lightDirection("spike_spot", null), [0, 1, 0]);
    expectDirection(lightDirection("wall_spot", null, 90), [1, 0, 0]);
    expectDirection(lightDirection("wall_spot", { yawDeg: -90, pitchDeg: 0 }, 90), [-1, 0, 0]);
  });

  it("places emitters at their visible heads and rotates local offsets with the body", () => {
    expectDirection(lightSourceOffset("lamp_post"), [0, 1.31, 0]);
    expectDirection(lightSourceOffset("wall_spot"), [0, 0.07, 0.17]);
    expectDirection(lightSourceOffset("wall_spot", 90), [0.17, 0.07, 0]);
    expectDirection(lightSourceOffset("floor_lamp"), [0, 1.33, 0]);
    expectDirection(lightSourceOffset("floor_spot"), [0, 1.33, 0.12]);
    expectDirection(lightSourceOffset("ceiling_spot"), [0.055, -0.1, 0]);
    expectDirection(lightSourcePosition([2, 3, 4], "lamp_post", 0, 1.5), [2, 5.81, 4]);
  });

  it("keeps every scaled optical origin on or just outside its visible fixture head", () => {
    for (const [symbol, source] of Object.entries(PHYSICAL_LIGHT_SOURCE_OFFSET)) {
      const box = symbolGeometry(symbol as PlacementSymbol).boundingBox!;
      const margin = 0.03;
      expect(source[0], `${symbol} source x`).toBeGreaterThanOrEqual(box.min.x - margin);
      expect(source[0], `${symbol} source x`).toBeLessThanOrEqual(box.max.x + margin);
      expect(source[1], `${symbol} source y`).toBeGreaterThanOrEqual(box.min.y - margin);
      expect(source[1], `${symbol} source y`).toBeLessThanOrEqual(box.max.y + margin);
      expect(source[2], `${symbol} source z`).toBeGreaterThanOrEqual(box.min.z - margin);
      expect(source[2], `${symbol} source z`).toBeLessThanOrEqual(box.max.z + margin);
    }
  });

  it("maps yaw around +Y and pitch from the horizontal", () => {
    expectDirection(directionFromAim({ yawDeg: 0, pitchDeg: 0 }), [0, 0, 1]);
    expectDirection(directionFromAim({ yawDeg: 90, pitchDeg: 0 }), [1, 0, 0]);
    expectDirection(directionFromAim({ yawDeg: -90, pitchDeg: 0 }), [-1, 0, 0]);
    expectDirection(directionFromAim({ yawDeg: 42, pitchDeg: -90 }), [0, -1, 0]);
  });

  it("derives persisted aim angles from a physical target point", () => {
    expect(aimFromTarget([1, 2, 3], [1, 2, 8])).toEqual({ yawDeg: 0, pitchDeg: 0 });
    expect(aimFromTarget([1, 2, 3], [6, 2, 3])).toEqual({ yawDeg: 90, pitchDeg: 0 });
    expect(aimFromTarget([1, 2, 3], [1, -3, 3])).toEqual({ yawDeg: 0, pitchDeg: -90 });
    expect(aimFromTarget([1, 2, 3], [1, 2, 3])).toBeNull();

    const aim = aimFromTarget([0, 0, 0], [2, 3, -4]);
    expect(aim).not.toBeNull();
    const direction = directionFromAim(aim!);
    const length = Math.hypot(2, 3, -4);
    expectDirection(direction, [2 / length, 3 / length, -4 / length]);
  });
});
