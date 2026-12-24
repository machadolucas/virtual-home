import { z } from "zod";

export const HA_CONTROL_TTL_MS = 30_000;

export const haRgbColorSchema = z.tuple([
  z.number().int().min(0).max(255),
  z.number().int().min(0).max(255),
  z.number().int().min(0).max(255),
]);

/** What linked equipment may expose for control. Locks, alarms, covers and everything else stay out. */
export const HA_CONTROL_DOMAINS = ["light", "switch", "climate", "fan", "vacuum"] as const;
export type HaControlDomain = (typeof HA_CONTROL_DOMAINS)[number];
/** What every client understands. A client has to ask for the other kinds by name. */
export const HA_BASIC_CONTROL_DOMAINS = ["light", "switch"] as const satisfies readonly HaControlDomain[];

/** No device-reported limit widens this: a thermostat that goes hotter is not for a room. */
export const ROOM_TARGET_C = { min: 5, max: 35 } as const;
export const HVAC_MODES = ["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"] as const;
export type HvacMode = (typeof HVAC_MODES)[number];

const turnOffSchema = z.object({ type: z.literal("turn_off") }).strict();
const turnOnSchema = z
  .object({
    type: z.literal("turn_on"),
    brightness: z.number().int().min(0).max(255).optional(),
    colorTempKelvin: z.number().int().min(1_000).max(12_000).optional(),
    rgbColor: haRgbColorSchema.optional(),
  })
  .strict()
  .refine((value) => !(value.colorTempKelvin !== undefined && value.rgbColor !== undefined), {
    message: "Color temperature and RGB color cannot be sent together.",
  });

/** Lights and switches only. AI clients keep to these. */
export const haBasicControlCommandSchema = z.discriminatedUnion("type", [turnOffSchema, turnOnSchema]);

export const haControlCommandSchema = z.discriminatedUnion("type", [
  turnOffSchema,
  turnOnSchema,
  z.object({
    type: z.literal("set_temperature"),
    temperature: z.number().min(ROOM_TARGET_C.min).max(ROOM_TARGET_C.max),
  }).strict(),
  z.object({ type: z.literal("set_hvac_mode"), mode: z.enum(HVAC_MODES) }).strict(),
  z.object({ type: z.literal("set_speed"), percentage: z.number().int().min(1).max(100) }).strict(),
  z.object({ type: z.literal("start") }).strict(),
  z.object({ type: z.literal("pause") }).strict(),
  z.object({ type: z.literal("return_home") }).strict(),
  z.object({ type: z.literal("activate_scene") }).strict(),
]);

export type HaControlCommand = z.infer<typeof haControlCommandSchema>;
export type HaRgbColor = z.infer<typeof haRgbColorSchema>;

const COMMANDS: Record<HaControlDomain | "scene", readonly HaControlCommand["type"][]> = {
  light: ["turn_on", "turn_off"],
  switch: ["turn_on", "turn_off"],
  fan: ["turn_on", "turn_off", "set_speed"],
  climate: ["set_temperature", "set_hvac_mode"],
  vacuum: ["start", "pause", "return_home"],
  scene: ["activate_scene"],
};

export function isHaControlDomain(domain: string): domain is HaControlDomain {
  return (HA_CONTROL_DOMAINS as readonly string[]).includes(domain);
}

export interface HaControlCapabilities {
  brightness: boolean;
  colorTemperature: boolean;
  color: boolean;
  minKelvin: number | null;
  maxKelvin: number | null;
  /** Null for a device that isn't a room thermostat, such as a sauna or a boiler. */
  climate?: { minC: number; maxC: number; stepC: number; target: boolean; modes: HvacMode[] } | null;
  /** `stepPct` is the distance between two speeds: 20 for a fan with five. */
  fan?: { turnOn: boolean; turnOff: boolean; speed: boolean; stepPct: number };
  vacuum?: { start: boolean; pause: boolean; returnHome: boolean };
}

export interface HaControlEntity {
  registryId: string;
  entityId: string;
  name: string;
  state: string;
  /** Home Assistant sample times, in epoch milliseconds. */
  lastUpdatedMs?: number | null;
  lastReportedMs?: number | null;
  available: boolean;
  capabilities: HaControlCapabilities;
  brightness: number | null;
  colorTempKelvin: number | null;
  rgbColor: HaRgbColor | null;
  climate?: { targetC: number | null; currentC: number | null; action: string | null };
  fan?: { percentage: number | null };
}

export interface HaScene {
  registryId: string;
  name: string;
  /** The model room its area is confirmed as, if any. */
  roomId: string | null;
  areaName: string | null;
  available: boolean;
}

export interface HaScenesResponse {
  connected: boolean;
  scenes: HaScene[];
}

export interface EquipmentHaControlsResponse {
  connected: boolean;
  entities: HaControlEntity[];
}

function numberAttribute(attributes: Record<string, unknown>, key: string): number | null {
  const value = attributes[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function colorModes(attributes: Record<string, unknown>): Set<string> {
  const raw = attributes.supported_color_modes;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((value): value is string => typeof value === "string"));
}

/** Home Assistant's `ClimateEntityFeature`, `FanEntityFeature` and `VacuumEntityFeature` bits. */
const CLIMATE_TARGET = 1;
const FAN_SPEED = 1;
const FAN_TURN_OFF = 16;
const FAN_TURN_ON = 32;
const VACUUM_PAUSE = 4;
const VACUUM_RETURN = 16;
const VACUUM_START = 8192;

function roomThermostat(attributes: Record<string, unknown>, features: number): HaControlCapabilities["climate"] {
  const min = numberAttribute(attributes, "min_temp");
  const max = numberAttribute(attributes, "max_temp");
  // Without limits, or above a room's, this could be a sauna, a boiler or a reading in Fahrenheit.
  if (min === null || max === null || min >= max || max > ROOM_TARGET_C.max) return null;
  const step = numberAttribute(attributes, "target_temp_step");
  const listed = Array.isArray(attributes.hvac_modes) ? attributes.hvac_modes : [];
  return {
    minC: Math.max(min, ROOM_TARGET_C.min),
    maxC: max,
    stepC: step !== null && step >= 0.1 && step <= 1 ? step : 0.5,
    target: (features & CLIMATE_TARGET) !== 0,
    modes: HVAC_MODES.filter((mode) => listed.includes(mode)),
  };
}

export function capabilitiesForEntity(
  domain: string,
  attributes: Record<string, unknown>,
): HaControlCapabilities {
  if (domain !== "light") {
    const none: HaControlCapabilities = {
      brightness: false,
      colorTemperature: false,
      color: false,
      minKelvin: null,
      maxKelvin: null,
    };
    const features = numberAttribute(attributes, "supported_features") ?? 0;
    if (domain === "climate") return { ...none, climate: roomThermostat(attributes, features) };
    if (domain === "fan") {
      const step = numberAttribute(attributes, "percentage_step");
      return {
        ...none,
        fan: {
          stepPct: step !== null && step >= 1 && step <= 100 ? step : 1,
          turnOn: (features & FAN_TURN_ON) !== 0,
          turnOff: (features & FAN_TURN_OFF) !== 0,
          speed: (features & FAN_SPEED) !== 0,
        },
      };
    }
    if (domain === "vacuum") {
      return {
        ...none,
        vacuum: {
          start: (features & VACUUM_START) !== 0,
          pause: (features & VACUUM_PAUSE) !== 0,
          returnHome: (features & VACUUM_RETURN) !== 0,
        },
      };
    }
    return none;
  }

  const modes = colorModes(attributes);
  const colorTemperature = modes.has("color_temp");
  const color = ["hs", "xy", "rgb", "rgbw", "rgbww"].some((mode) => modes.has(mode));
  const brightness = ["brightness", "color_temp", "hs", "xy", "rgb", "rgbw", "rgbww", "white"].some(
    (mode) => modes.has(mode),
  );
  return {
    brightness,
    colorTemperature,
    color,
    minKelvin: colorTemperature ? numberAttribute(attributes, "min_color_temp_kelvin") : null,
    maxKelvin: colorTemperature ? numberAttribute(attributes, "max_color_temp_kelvin") : null,
  };
}

export function assertSupportedCommand(
  domain: string,
  capabilities: HaControlCapabilities,
  command: HaControlCommand,
): string | null {
  if (domain !== "scene" && !isHaControlDomain(domain)) return "entity_domain";
  if (!COMMANDS[domain].includes(command.type)) return "command";
  switch (command.type) {
    case "activate_scene":
      return null;
    case "set_temperature": {
      const room = capabilities.climate;
      if (!room?.target) return "temperature";
      return command.temperature < room.minC || command.temperature > room.maxC ? "temperature_range" : null;
    }
    case "set_hvac_mode":
      return capabilities.climate?.modes.includes(command.mode) ? null : "hvac_mode";
    case "set_speed":
      return capabilities.fan?.speed ? null : "speed";
    case "start":
      return capabilities.vacuum?.start ? null : "start";
    case "pause":
      return capabilities.vacuum?.pause ? null : "pause";
    case "return_home":
      return capabilities.vacuum?.returnHome ? null : "return_home";
    case "turn_off":
      return domain === "fan" && !capabilities.fan?.turnOff ? "turn_off" : null;
  }
  if (domain === "fan" && !capabilities.fan?.turnOn) return "turn_on";
  if (domain !== "light" && Object.keys(command).length > 1) return `${domain}_options`;
  if (command.brightness !== undefined && !capabilities.brightness) return "brightness";
  if (command.colorTempKelvin !== undefined) {
    if (!capabilities.colorTemperature) return "color_temperature";
    if (capabilities.minKelvin !== null && command.colorTempKelvin < capabilities.minKelvin)
      return "color_temperature_range";
    if (capabilities.maxKelvin !== null && command.colorTempKelvin > capabilities.maxKelvin)
      return "color_temperature_range";
  }
  if (command.rgbColor !== undefined && !capabilities.color) return "color";
  return null;
}

/**
 * Scenes that a lighting bridge stores can only set lights. A scene made in Home Assistant can hold
 * anything, a lock included, and the registry does not say what is in it. Those stay out.
 */
export function isLightingScene(platform: string | null, manufacturer: string | null): boolean {
  return platform === "hue" || (platform === "mqtt" && manufacturer === "Zigbee2MQTT");
}

export function serviceCallForCommand(command: HaControlCommand): {
  service: string;
  serviceData?: Record<string, unknown>;
} {
  switch (command.type) {
    case "turn_off":
      return { service: "turn_off" };
    case "activate_scene":
      return { service: "turn_on" };
    case "set_temperature":
      return { service: "set_temperature", serviceData: { temperature: command.temperature } };
    case "set_hvac_mode":
      return { service: "set_hvac_mode", serviceData: { hvac_mode: command.mode } };
    case "set_speed":
      return { service: "set_percentage", serviceData: { percentage: command.percentage } };
    case "start":
      return { service: "start" };
    case "pause":
      return { service: "pause" };
    case "return_home":
      return { service: "return_to_base" };
  }
  const serviceData: Record<string, unknown> = {};
  if (command.brightness !== undefined) serviceData.brightness = command.brightness;
  if (command.colorTempKelvin !== undefined)
    serviceData.color_temp_kelvin = command.colorTempKelvin;
  if (command.rgbColor !== undefined) serviceData.rgb_color = command.rgbColor;
  return Object.keys(serviceData).length > 0
    ? { service: "turn_on", serviceData }
    : { service: "turn_on" };
}
