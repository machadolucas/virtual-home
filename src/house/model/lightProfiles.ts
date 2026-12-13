import type { Vec3 } from "./types";

/** Public product specifications. This payload contains no HA registry or serial numbers. */
export interface ModelLightProfile {
  source: "model";
  label: string;
  lumens: number;
  /** Output at warm white when the listed maximum is at 4,000 K. */
  warmLumens?: number;
  peakCandela?: number;
  /** Full beam angle at half the peak intensity. */
  beamDeg?: number;
  /** Set for products specified by the output of a known strip length. */
  referenceLengthM?: number;
}

export type LightProfile = ModelLightProfile | { source: "estimated" };

export interface FixtureLightOptics {
  /** Three.js intensity at HA brightness 255. */
  intensity: number;
  rangeM: number;
  /** Three.js cone angle from the forward axis, in radians. */
  angle: number;
  penumbra: number;
  bar?: { axis: Vec3; lengthM: number };
}

export const LEGACY_POINT_INTENSITY = 18;
export const LEGACY_SPOT_INTENSITY = 55;
const DEFAULT_DIFFUSE_LUMENS = 806;
const DEFAULT_SPOT_CANDELA = 550;

/** Visual estimates for controllers and unknown bulbs. Never reported as catalogue ratings. */
const estimatedLumens: Record<string, number> = {
  wall_lamp: 600, ceiling_lamp: 1200, floor_lamp: 800, lamp_post: 600,
  led_bar_horizontal: 650, led_bar_vertical: 650,
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function fixtureLightOptics(
  profile: LightProfile | null | undefined,
  spot: boolean,
  symbol: string,
  colorTemp: number | null,
  lengthM: number,
  rotationYDeg: number,
): FixtureLightOptics {
  const model = profile?.source === "model" ? profile : null;
  const vertical = symbol === "led_bar_vertical";
  const bar = vertical || symbol === "led_bar_horizontal";
  const indicator = symbol === "wifi_access_point";
  const yaw = rotationYDeg * Math.PI / 180;
  const beamDeg = model?.beamDeg ?? (symbol === "spike_spot" ? 30 : symbol === "wall_spot" ? 46 : 40);
  const fluxScale = bar && (!model || model.referenceLengthM)
    ? clamp(lengthM / (model?.referenceLengthM ?? 1), 0.05, 8) : 1;
  const lumens = model?.lumens ?? estimatedLumens[symbol] ?? DEFAULT_DIFFUSE_LUMENS;
  const whiteMix = colorTemp === null ? 1 : clamp((colorTemp - 2700) / 1300, 0, 1);
  const warmScale = model?.warmLumens !== undefined
    ? (model.warmLumens + (lumens - model.warmLumens) * whiteMix) / lumens : 1;
  // When peak intensity is unavailable, approximate a smooth conical distribution from flux.
  const solidAngle = 2 * Math.PI * (1 - Math.cos(beamDeg * Math.PI / 360));
  const peak = model?.peakCandela ?? (model?.beamDeg
    ? lumens / solidAngle : DEFAULT_SPOT_CANDELA * clamp(lumens / DEFAULT_DIFFUSE_LUMENS, 0.4, 2.5));
  const pointPower = LEGACY_POINT_INTENSITY * lumens / DEFAULT_DIFFUSE_LUMENS * fluxScale;
  const spotPower = LEGACY_SPOT_INTENSITY * peak / DEFAULT_SPOT_CANDELA;
  const power = spot ? spotPower : pointPower;
  // Anchor the smoothstep at half the peak where the catalogue beam angle is measured.
  const halfBeam = beamDeg * Math.PI / 360;
  const angle = halfBeam * 1.25;
  const inner = Math.acos(2 * Math.cos(halfBeam) - Math.cos(angle));
  const axis: Vec3 = vertical ? [0, 1, 0] : [Math.cos(yaw), 0, -Math.sin(yaw)];
  // Use maximum nominal output for the reach so dimming or changing colour reuses shadow depth.
  const rangeM = spot ? clamp(8 * Math.sqrt(spotPower / LEGACY_SPOT_INTENSITY), 3, 12) :
    clamp(5 * Math.sqrt(pointPower / LEGACY_POINT_INTENSITY), 2, 10);
  return {
    intensity: indicator ? 0.035 : power * warmScale,
    rangeM: indicator ? 0.32 : rangeM,
    angle,
    penumbra: 1 - inner / angle,
    ...(bar && { bar: { axis, lengthM } }),
  };
}
