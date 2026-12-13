import type { Vec3 } from "./types";
import { PHYSICAL_LIGHT_SOURCE_OFFSET } from "./equipmentDimensions";

export interface LightAim {
  /** Rotation around site +Y. Zero points along +Z; +90 points along +X. */
  yawDeg: number;
  /** Elevation from horizontal. -90 points down; +90 points up. */
  pitchDeg: number;
}

export interface LightStateInput {
  entityId: string | null | undefined;
  state: string | null | undefined;
  brightness?: number | null;
  colorMode?: string | null;
  rgbColor?: readonly [number, number, number] | null;
  hsColor?: readonly [number, number] | null;
  xyColor?: readonly [number, number] | null;
  colorTempKelvin?: number | null;
  colorTempMireds?: number | null;
  /** False when the HA stream is disconnected or this reading is stale. */
  live?: boolean;
}

export interface LightAppearance {
  /** HA brightness mapped to the inclusive 0..1 interval. */
  intensity: number;
  /** Normalized sRGB channels in the inclusive 0..1 interval. */
  color: Vec3;
}

const DOWN: LightAim = { yawDeg: 0, pitchDeg: -90 };
const UP: LightAim = { yawDeg: 0, pitchDeg: 90 };
const SPOTLIGHT_SYMBOLS = new Set([
  "wall_spot",
  "floor_spot",
  "ceiling_spot",
  "spike_spot",
  "downlight",
]);
/** A warm household bulb when HA exposes no colour capability/value. */
export const DEFAULT_LIGHT_COLOR_KELVIN = 2_700;

const radians = (degrees: number): number => (degrees * Math.PI) / 180;
const degrees = (radiansValue: number): number => (radiansValue * 180) / Math.PI;
const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export function isLightEntity(entityId: string | null | undefined): boolean {
  return typeof entityId === "string" && entityId.startsWith("light.") && entityId.length > 6;
}

/** Use the same light identity for physical rendering and model lookup. */
export function placementLightEntity<T extends { entityId: string; registryId?: string | null }>(
  entityId: string | null | undefined,
  links: readonly T[] | undefined,
): T | { entityId: string; registryId?: null } | undefined {
  if (entityId && isLightEntity(entityId)) {
    return links?.find((link) => link.entityId === entityId) ?? { entityId };
  }
  return links?.find((link) => isLightEntity(link.entityId));
}

/** Symbols whose HA light should use a directional scene emitter and expose beam aiming. */
export function isSpotlightSymbol(symbol: string | null | undefined): boolean {
  return typeof symbol === "string" && SPOTLIGHT_SYMBOLS.has(symbol);
}

/** Default beam direction for a symbol with no explicitly saved aim. */
export function defaultLightAim(
  symbol: string | null | undefined,
  rotationYDeg = 0,
): LightAim {
  if (symbol === "spike_spot") return { ...UP };
  if (["security_camera", "motion_sensor"].includes(symbol ?? "")) return { yawDeg: rotationYDeg, pitchDeg: 0 };
  if (symbol === "wall_spot") return { yawDeg: rotationYDeg, pitchDeg: 0 };
  if (symbol === "floor_spot") return { yawDeg: rotationYDeg, pitchDeg: -45 };
  return { ...DOWN };
}

/** Convert the persisted yaw/pitch pair to a normalized site-space direction. */
export function directionFromAim(aim: LightAim): Vec3 {
  const yaw = radians(aim.yawDeg);
  const pitch = radians(clamp(aim.pitchDeg, -90, 90));
  const horizontal = Math.cos(pitch);
  return [Math.sin(yaw) * horizontal, Math.sin(pitch), Math.cos(yaw) * horizontal];
}

/** Resolve an explicit aim, or the honest symbol default when one has not been recorded. */
export function lightDirection(
  symbol: string | null | undefined,
  aim: LightAim | null | undefined,
  rotationYDeg = 0,
): Vec3 {
  return directionFromAim(aim ?? defaultLightAim(symbol, rotationYDeg));
}

/**
 * The emitter's offset from the persisted mount point, in site axes. Local X/Z offsets rotate
 * with the fixture body so wall-mounted heads stay on the visible aperture when body yaw changes.
 */
export function lightSourceOffset(
  symbol: string | null | undefined,
  rotationYDeg = 0,
): Vec3 {
  const local: Vec3 = PHYSICAL_LIGHT_SOURCE_OFFSET[symbol ?? ""] ?? (
    [0, -0.065, 0]
  );
  const yaw = radians(rotationYDeg);
  return [
    local[0] * Math.cos(yaw) + local[2] * Math.sin(yaw),
    local[1],
    -local[0] * Math.sin(yaw) + local[2] * Math.cos(yaw),
  ];
}

/** Resolve an emitter source in presentation space, including the current explode offset. */
export function lightSourcePosition(
  position: Vec3,
  symbol: string | null | undefined,
  rotationYDeg = 0,
  presentationYOffset = 0,
  aim?: LightAim | null,
): Vec3 {
  let offset = lightSourceOffset(symbol, rotationYDeg);
  if (["motion_sensor", "security_camera"].includes(symbol ?? "") && aim) {
    const local = PHYSICAL_LIGHT_SOURCE_OFFSET[symbol ?? ""] ?? [0, 0.06, 0.045];
    const pitch = radians(-aim.pitchDeg), yaw = radians(aim.yawDeg);
    const y = local[1] * Math.cos(pitch) - local[2] * Math.sin(pitch);
    const z = local[1] * Math.sin(pitch) + local[2] * Math.cos(pitch);
    offset = [z * Math.sin(yaw), y, z * Math.cos(yaw)];
  }
  return [
    position[0] + offset[0],
    position[1] + presentationYOffset + offset[1],
    position[2] + offset[2],
  ];
}

/** Aim from one physical site-space point to another. */
export function aimFromTarget(origin: Vec3, target: Vec3): LightAim | null {
  const dx = target[0] - origin[0];
  const dy = target[1] - origin[1];
  const dz = target[2] - origin[2];
  const horizontal = Math.hypot(dx, dz);
  if (horizontal === 0 && dy === 0) return null;
  return {
    yawDeg: degrees(Math.atan2(dx, dz)),
    pitchDeg: degrees(Math.atan2(dy, horizontal)),
  };
}

/**
 * Convert a normalized HA light state to scene-ready appearance. Non-light
 * domains and untrustworthy readings intentionally produce no emission.
 */
export function lightAppearance(input: LightStateInput, enhanced = true): LightAppearance | null {
  if (!isLightEntity(input.entityId) || input.live === false) return null;
  if (input.state?.toLocaleLowerCase() !== "on") return null;

  const brightness = finite(input.brightness);
  const intensity = brightness === null ? 1 : clamp(brightness, 0, 255) / 255;
  const temperature = kelvin(reportedTemperature(input));
  const color = (enhanced ? activeColor(input, temperature) :
    rgb(input.rgbColor) ?? hs(input.hsColor) ?? temperature) ?? kelvin(DEFAULT_LIGHT_COLOR_KELVIN)!;

  return { intensity, color };
}

function activeColor(input: LightStateInput, temperature: Vec3 | null): Vec3 | null {
  switch (input.colorMode) {
    case "color_temp": return temperature;
    case "hs": return hs(input.hsColor) ?? rgb(input.rgbColor);
    case "xy": return rgb(input.rgbColor) ?? xy(input.xyColor) ?? hs(input.hsColor);
    case "rgb":
    case "rgbw":
    case "rgbww": return rgb(input.rgbColor) ?? hs(input.hsColor) ?? xy(input.xyColor);
    case "onoff":
    case "brightness":
    case "white": return null;
    default: return rgb(input.rgbColor) ?? hs(input.hsColor) ?? temperature ?? xy(input.xyColor);
  }
}

function reportedTemperature(input: LightStateInput): number | null {
  const temperature = finite(input.colorTempKelvin);
  if (temperature !== null && temperature > 0) return temperature;
  const mireds = finite(input.colorTempMireds);
  return mireds !== null && mireds > 0 ? 1_000_000 / mireds : null;
}

/** Use a temperature-dependent flux only for white output. */
export function whiteLightTemperature(input: LightStateInput): number | null {
  if (input.colorMode === "color_temp") return reportedTemperature(input);
  if (!input.colorMode && !rgb(input.rgbColor) && !hs(input.hsColor)) {
    return reportedTemperature(input);
  }
  return null;
}

function finite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rgb(value: readonly [number, number, number] | null | undefined): Vec3 | null {
  if (!value || value.some((channel) => !Number.isFinite(channel))) return null;
  return value.map((channel) => clamp(channel, 0, 255) / 255) as Vec3;
}

/** HA hs_color is HSV hue/saturation with value supplied separately as brightness. */
function hs(value: readonly [number, number] | null | undefined): Vec3 | null {
  if (!value || !Number.isFinite(value[0]) || !Number.isFinite(value[1])) return null;
  const hue = ((value[0] % 360) + 360) % 360;
  const saturation = clamp(value[1], 0, 100) / 100;
  const chroma = saturation;
  const section = hue / 60;
  const secondary = chroma * (1 - Math.abs((section % 2) - 1));
  let channels: Vec3;
  if (section < 1) channels = [chroma, secondary, 0];
  else if (section < 2) channels = [secondary, chroma, 0];
  else if (section < 3) channels = [0, chroma, secondary];
  else if (section < 4) channels = [0, secondary, chroma];
  else if (section < 5) channels = [secondary, 0, chroma];
  else channels = [chroma, 0, secondary];
  const offset = 1 - chroma;
  return channels.map((channel) => channel + offset) as Vec3;
}

/** CIE xy chromaticity to normalized sRGB. Brightness is applied separately. */
function xy(value: readonly [number, number] | null | undefined): Vec3 | null {
  if (!value) return null;
  const [x, y] = value;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y <= 0 || x + y > 1) return null;
  const X = x / y;
  const Z = (1 - x - y) / y;
  const linear = [
    Math.max(0, 3.2406 * X - 1.5372 - 0.4986 * Z),
    Math.max(0, -0.9689 * X + 1.8758 + 0.0415 * Z),
    Math.max(0, 0.0557 * X - 0.2040 + 1.0570 * Z),
  ];
  const peak = Math.max(...linear);
  if (!Number.isFinite(peak) || peak <= 0) return null;
  return linear.map((channel) => {
    const normalized = channel / peak;
    return normalized <= 0.0031308 ? 12.92 * normalized : 1.055 * normalized ** (1 / 2.4) - 0.055;
  }) as Vec3;
}

/** Approximate a black-body colour in sRGB; HA commonly reports 2,000–6,500 K. */
function kelvin(value: number | null | undefined): Vec3 | null {
  const valid = finite(value);
  if (valid === null || valid <= 0) return null;
  const temperature = clamp(valid, 1_000, 40_000) / 100;
  const red =
    temperature <= 66 ? 255 : 329.698727446 * Math.pow(temperature - 60, -0.1332047592);
  const green =
    temperature <= 66
      ? 99.4708025861 * Math.log(temperature) - 161.1195681661
      : 288.1221695283 * Math.pow(temperature - 60, -0.0755148492);
  const blue =
    temperature >= 66
      ? 255
      : temperature <= 19
        ? 0
        : 138.5177312231 * Math.log(temperature - 10) - 305.0447927307;
  return [red, green, blue].map((channel) => clamp(channel, 0, 255) / 255) as Vec3;
}
