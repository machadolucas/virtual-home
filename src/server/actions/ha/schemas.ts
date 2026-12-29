import "server-only";
import { z } from "zod";
import { ASSET_CATEGORIES, CONDITION_RULE_KINDS, HA_LINK_ROLES, PRIORITIES } from "@/db/schema";

/** Input shapes for the Home Assistant settings actions. */

const mappingKey = z.string().regex(/^[a-f0-9]{64}$/);

export const decideMappingInput = z.object({
  haKind: z.enum(["area", "floor"]),
  haId: z.string().min(1),
  /** Older clients can reject the saved choice without resending the location. */
  locationId: z.string().min(1).nullable().optional(),
  decision: z.enum(["confirm", "reject", "clear"]),
  review: z.strictObject({
    accountId: z.string().min(1).max(240),
    sourceKey: mappingKey,
    decisionKey: mappingKey.nullable(),
    locationKey: mappingKey.nullable(),
  }).optional(),
}).refine(value => !value.review || (value.decision === "clear"
  ? value.locationId == null && value.review.locationKey === null
  : value.locationId != null && value.review.locationKey !== null), {
  message: "Review the chosen location before deciding the mapping.",
});

const entitySelections = z
  .array(z.object({ registryId: z.string().min(1), role: z.enum(HA_LINK_ROLES) }))
  .max(50)
  .superRefine((entities, ctx) => {
    const registryIds = new Set<string>();
    const exclusiveRoles = new Set<string>();
    for (const [index, entity] of entities.entries()) {
      if (registryIds.has(entity.registryId)) {
        ctx.addIssue({
          code: "custom",
          message: "an entity can only be selected once",
          path: [index, "registryId"],
        });
      }
      registryIds.add(entity.registryId);
      if (entity.role !== "primary" && entity.role !== "battery_level") continue;
      if (exclusiveRoles.has(entity.role)) {
        ctx.addIssue({
          code: "custom",
          message: `only one ${entity.role} entity may be selected`,
          path: [index, "role"],
        });
      }
      exclusiveRoles.add(entity.role);
    }
  });

const placement = z.object({ value: z.string().min(1), reviewKey: mappingKey });
const reviewedDevice = z.object({
  deviceId: z.string().min(1),
  deviceKey: mappingKey,
});

export const previewAdoptionRoomInput = z.object({
  accountId: z.string().min(1).max(240),
  placement,
  devices: z.array(reviewedDevice).min(1).max(50)
    .refine(rows => new Set(rows.map(row => row.deviceId)).size === rows.length),
});

/**
 * Bulk "import & link", for the case the single-device dialog cannot serve: a registry with
 * hundreds of devices.
 *
 * The role per entity is explicit rather than guessed: `battery_level` decides what the
 * low-battery rule watches, and guessing that from a device class would quietly point a rule at
 * the wrong sensor. Only an explicit one-time room can place a unit without a confirmed mapping.
 *
 * Capped at 50 per call because AGENTS.md rule 3 asks for short transactions and chunked bulk
 * work; the caller sends chunks and reports progress.
 */
export const importDevicesInput = z.object({
  accountId: z.string().min(1).max(240),
  devices: z
    .array(
      reviewedDevice.extend({
        // A server from before explicit pairing must reject this mode even if it
        // strips unknown fields. Silently dropping a target would create equipment.
        guided: z.enum(["ready", "match", "place", "pair"]).optional(),
        placement: placement.optional(),
        matchChoice: z.enum(["existing", "separate"]).optional(),
        target: z.strictObject({
          assetId: z.string().min(1).max(128),
          targetKey: z.string().regex(/^[a-f0-9]{64}$/),
        }).optional(),
        mappedLocationId: z.string().min(1).nullable(),
        category: z.enum(ASSET_CATEGORIES).optional(),
        entities: entitySelections.default([]),
      }),
    )
    .min(1)
    .max(50)
    .superRefine((devices, ctx) => {
      const deviceIds = new Set<string>();
      const pairing = devices.some(device => device.target || device.guided === "pair");
      const targetIds = new Set<string>();
      const room = devices.find(row => row.placement)?.placement;
      for (const [index, device] of devices.entries()) {
        if (device.guided === "place"
          ? !device.placement || device.mappedLocationId !== null || device.matchChoice !== undefined
            || device.placement.value !== room?.value || device.placement.reviewKey !== room?.reviewKey
          : device.placement !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: "Choose one room only for devices without a confirmed mapping.",
            path: [index, "placement"],
          });
        }
        if (deviceIds.has(device.deviceId)) {
          ctx.addIssue({
            code: "custom",
            message: "a device can only be selected once",
            path: [index, "deviceId"],
          });
        }
        deviceIds.add(device.deviceId);
        if (!pairing) continue;
        if (!device.target || device.guided !== "pair" || device.matchChoice || device.entities.length ||
            targetIds.has(device.target.assetId)) {
          ctx.addIssue({
            code: "custom",
            message: "Pair each whole device with a different equipment record in a separate review.",
            path: [index, "target"],
          });
        } else targetIds.add(device.target.assetId);
      }
    }),
  category: z.enum(ASSET_CATEGORIES),
  /** Apply each device's confirmed area→room mapping as the equipment location. */
  useMappedLocation: z.boolean().default(true),
  /** A guided review opened from a specific room must stay in that reviewed room. */
  reviewedDestination: placement.optional(),
  idempotencyKey: z.string().min(8).max(200),
}).refine(({ reviewedDestination, useMappedLocation, devices }) =>
  !reviewedDestination || (useMappedLocation && devices.every(row =>
    (row.guided === "ready" || row.guided === "match") && row.mappedLocationId === reviewedDestination.value)), {
  message: "Review only devices mapped to the selected room.", path: ["reviewedDestination"],
}).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, selection }));

export const importDeviceInput = z.object({
  deviceId: z.string().min(1),
  review: z.object({
    accountId: z.string().min(1),
    linkedAssetId: z.string().min(1).nullable(),
    deviceKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    targetKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    locationId: z.string().min(1).nullable(),
    source: z.enum(["suggested", "confirmed"]).nullable(),
    service: z.boolean(),
  }).optional(),
  /** `null` creates a new asset; a value links the device to that existing one. */
  existingAssetId: z.string().min(1).nullable().optional(),
  name: z.string().trim().min(1).max(200),
  category: z.string().min(1),
  manufacturer: z
    .string()
    .trim()
    .max(200)
    .transform((value) => (value === "" ? null : value))
    .nullable()
    .optional(),
  modelName: z
    .string()
    .trim()
    .max(200)
    .transform((value) => (value === "" ? null : value))
    .nullable()
    .optional(),
  locationId: z.string().min(1).nullable().optional(),
  isVirtual: z.boolean().default(false),
  /** Link the device row itself, in addition to the entities. */
  linkDevice: z.boolean().default(true),
  entities: entitySelections.default([]),
  idempotencyKey: z.string().min(8).max(200).optional(),
});

const ruleReview = {
  expectedAccountId: z.string().min(1).max(240).optional(),
  expectedUpdatedAtMs: z.number().int().nonnegative().optional(),
};

export const upsertConditionRuleInput = z
  .object({
    ...ruleReview,
    ruleId: z.string().min(1).nullable().optional(),
    name: z.string().trim().min(1).max(200),
    kind: z.enum(CONDITION_RULE_KINDS),
    scope: z.enum(["all_batteries", "asset", "entity"]),
    assetId: z.string().min(1).nullable().optional(),
    haEntityRegistryId: z.string().min(1).nullable().optional(),
    thresholdPct: z.number().int().min(0).max(100).nullable().optional(),
    clearThresholdPct: z.number().int().min(0).max(100).nullable().optional(),
    sustainMinutes: z.number().int().min(0).max(20_160).nullable().optional(),
    clearSustainMinutes: z.number().int().min(0).max(20_160).nullable().optional(),
    defaultPartId: z.string().min(1).nullable().optional(),
    priority: z.enum(PRIORITIES).default("normal"),
    titleTemplate: z.string().trim().min(1).max(200),
    enabled: z.boolean().default(true),
  })
  .refine((value) => value.scope !== "asset" || value.assetId != null, {
    message: "a rule scoped to one piece of equipment needs that equipment",
    path: ["assetId"],
  })
  .refine((value) => value.scope !== "entity" || value.haEntityRegistryId != null, {
    message: "a rule scoped to one entity needs that entity",
    path: ["haEntityRegistryId"],
  })
  .refine(
    (value) =>
      value.thresholdPct == null ||
      value.clearThresholdPct == null ||
      value.clearThresholdPct > value.thresholdPct,
    {
      message:
        "the clear level must be above the low level, or the rule would open and close forever on a battery sitting on the line",
      path: ["clearThresholdPct"],
    },
  );

export const setConditionRuleEnabledInput = z.object({
  ...ruleReview,
  ruleId: z.string().min(1),
  enabled: z.boolean(),
});

export const deleteConditionRuleInput = z.object({ ...ruleReview, ruleId: z.string().min(1) });

export type ImportDeviceInput = z.infer<typeof importDeviceInput>;
export type UpsertConditionRuleInput = z.infer<typeof upsertConditionRuleInput>;
