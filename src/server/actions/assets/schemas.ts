import "server-only";
import { z } from "zod";
import { ASSET_DOCUMENT_ROLES } from "@/features/assets/labels";
import { SYSTEM_LOCATION_LIMIT, SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { PLACEMENT_SYMBOLS } from "@/house/model/placementSymbols";
import { importSystemReviewInput } from "@/server/queries/ha/importSystemReview";
import {
  ASSET_CATEGORIES,
  ASSET_STATUSES,
  CONSUMABLE_ROLES,
  DATE_PRECISIONS,
  HA_LINK_ROLES,
  HA_LINK_STATES,
  PART_UNITS,
  REPLACEMENT_REASONS,
  SYSTEM_KINDS,
  SYSTEM_STATUSES,
} from "@/db/schema";

/** Input shapes for the equipment actions. Separate module: `"use server"` files export only functions. */

export const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

const optionalText = z
  .string()
  .trim()
  .max(500)
  .transform((value) => (value === "" ? null : value))
  .nullable()
  .optional();

export const assetFields = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.enum(ASSET_CATEGORIES),
  manufacturer: optionalText,
  modelName: optionalText,
  serialNumber: optionalText,
  productCode: optionalText,
  locationId: z.string().min(1).nullable().optional(),
  parentAssetId: z.string().min(1).nullable().optional(),
  isVirtual: z.boolean().default(false),
  status: z.enum(ASSET_STATUSES).default("installed"),
  installedOn: localDate.nullable().optional(),
  installedOnPrecision: z.enum(DATE_PRECISIONS).nullable().optional(),
  purchasePriceCents: z.number().int().nonnegative().nullable().optional(),
  currency: z.string().trim().length(3).nullable().optional(),
  warrantyUntil: localDate.nullable().optional(),
  expectedLifeYears: z.number().int().min(0).max(200).nullable().optional(),
  /**
   * Free text, and the only place a "how to find it" note can live: there is no
   * `asset.location_note` column, and adding one is a schema change this slice does not own. The
   * form therefore asks for both in one field and labels it accordingly.
   */
  notes: z
    .string()
    .trim()
    .max(4000)
    .transform((value) => (value === "" ? null : value))
    .nullable()
    .optional(),
});

export const consumableLine = z.object({
  partId: z.string().min(1),
  role: z.enum(CONSUMABLE_ROLES),
  qtyMilli: z.number().int().positive(),
  notes: optionalText.describe("Omit to keep the note for this item and role. Use null to clear it."),
  expectedUnit: z.enum(PART_UNITS).optional(),
});

export const createAssetInput = assetFields.extend({
  idempotencyKey: z.string().min(8).max(200).optional(),
  consumables: z.array(consumableLine).max(30).default([]),
  systemIds: z.array(z.string().min(1)).max(20).default([]),
  /** Link these HA entities straight away — the "create from HA device" path uses this. */
  haDeviceId: z.string().min(1).nullable().optional(),
  haEntityLinks: z
    .array(
      z.object({
        registryId: z.string().min(1),
        role: z.enum(HA_LINK_ROLES),
      }),
    )
    .max(30)
    .default([]),
});

/** The manual creator binds both plain and file-backed saves to the account that opened the sheet. */
export const equipmentDraftInput = createAssetInput.omit({ idempotencyKey: true }).extend({
  expectedAccountId: z.string().min(1).max(128), requestId: z.string().min(8).max(200),
}).strict();
export type EquipmentDraft = z.infer<typeof equipmentDraftInput>;
export const equipmentFileDraftInput = equipmentDraftInput.extend({ fileRole: z.enum(["manual", "nameplate"]) });

export const createEquipmentFromFileInput = z.strictObject({
  fileId: z.string().min(1).max(128),
  name: assetFields.shape.name,
  status: z.enum(["installed", "planned"]),
  role: z.enum(ASSET_DOCUMENT_ROLES),
  expectedAccountId: z.string().min(1).max(128),
  requestId: z.string().min(8).max(200),
});

const equipmentIdentifiers = z.strictObject({
  modelName: z.string().nullable(),
  serialNumber: z.string().nullable(),
});

const nameplateValue = z.string().trim().min(1).max(500).regex(/^[^\r\n]+$/);

export const saveNameplateIdentifiersInput = z.strictObject({
  assetId: z.string().min(1).max(128),
  fileId: z.string().min(1).max(128),
  linkId: z.string().min(1).max(128),
  expectedAccountId: z.string().min(1).max(128),
  expectedIdentifiers: equipmentIdentifiers,
  modelName: nameplateValue.optional(),
  serialNumber: nameplateValue.optional(),
}).refine(value => value.modelName !== undefined || value.serialNumber !== undefined);

export const updateAssetInput = assetFields.extend({
  assetId: z.string().min(1),
  expectedAccountId: z.string().min(1).max(128).optional(),
  expectedDetails: z.strictObject({
    productCode: z.string().nullable(),
    parentAssetId: z.string().min(1).nullable(),
    purchasePriceCents: z.number().int().nonnegative().nullable(),
    currency: z.string().length(3),
    warrantyUntil: localDate.nullable(),
    expectedLifeYears: z.number().int().nullable(),
  }).optional(),
  status: z.enum(ASSET_STATUSES).optional(),
  expectedStatus: z.enum(ASSET_STATUSES).optional(),
  expectedName: z.string().optional(),
  expectedCategory: assetFields.shape.category.optional(),
  expectedLocation: z.strictObject({
    locationId: z.string().min(1).nullable(),
    isVirtual: z.boolean(),
  }).optional(),
  expectedNotes: z.string().nullable().optional(),
  expectedIdentifiers: equipmentIdentifiers.extend({ manufacturer: z.string().nullable().optional() }).optional(),
  expectedInstallationDate: z.object({
    installedOn: localDate.nullable(),
    installedOnPrecision: z.enum(DATE_PRECISIONS).nullable(),
  }).optional(),
}).refine(value => !value.expectedDetails || (value.purchasePriceCents === undefined) === (value.currency === undefined),
  { message: "Review the price and currency together.", path: ["purchasePriceCents"] });

export const setConsumablesInput = z.object({
  assetId: z.string().min(1),
  fromFit: z.object({
    fitId: z.string().min(1), unitName: z.string().min(1), partId: z.string().min(1), partName: z.string().min(1),
  }).optional(),
  accountId: z.string().min(1).max(128).optional(),
  // Compare the exact text that was opened, without trimming or normalizing legacy notes.
  expectedConsumables: z.array(consumableLine.omit({ expectedUnit: true }).extend({
    notes: z.string().nullable(),
  })).max(30).optional(),
  consumables: z.array(consumableLine).max(30),
});

export const retireAssetInput = z.object({
  assetId: z.string().min(1),
  /** `removed` when it is physically gone, `retired` when it is still there but out of service. */
  status: z.enum(["removed", "retired", "lost"]),
  removedOn: localDate,
  notes: optionalText,
});

/** The equipment list keeps a bounded selection across filter changes. */
const selectedEquipmentIds = z.array(z.string().min(1)).min(1).max(1000).refine(
  (ids) => new Set(ids).size === ids.length,
  "equipment ids must be unique",
);

export const bulkRemoveAssetsInput = z.object({
  assetIds: selectedEquipmentIds,
  idempotencyKey: z.string().min(8).max(200),
});

const houseSymbol = z.enum(PLACEMENT_SYMBOLS).nullable();
const expectedSymbols = z.array(z.strictObject({
  assetId: z.string().min(1).max(128),
  houseSymbol,
})).max(1000).optional();

export const bulkCategorizeAssetsInput = z.strictObject({
  expectedAccountId: z.string().min(1).max(128),
  requestId: z.string().min(8).max(200),
  selection: z.array(z.strictObject({
    assetId: z.string().min(1).max(128),
    category: assetFields.shape.category,
    updatedAtMs: z.number().int().nonnegative(),
    houseSymbol,
    locationId: z.string().min(1).max(128).nullable(),
    categoryReviewHash: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1).max(1000).refine(
    rows => new Set(rows.map(row => row.assetId)).size === rows.length,
    "equipment ids must be unique",
  ),
  category: assetFields.shape.category,
});

export const permanentlyDeleteAssetsInput = z.object({
  assetIds: z.array(z.string().min(1)).min(1).max(1000).refine(
    (ids) => new Set(ids).size === ids.length,
    "equipment ids must be unique",
  ),
  idempotencyKey: z.string().min(8).max(200),
});

/**
 * The replacement flow. Exactly one of `newAsset` / `existingAssetId` — the domain's
 * `NewAssetInput | ExistingAssetRef` union, expressed so a form can post either.
 */
export const replaceAssetInput = z
  .object({
    oldAssetId: z.string().min(1),
    review: z.strictObject({
      accountId: z.string().min(1),
      oldUpdatedAtMs: z.number().int().nonnegative(),
      spare: z.strictObject({ id: z.string().min(1), updatedAtMs: z.number().int().nonnegative() }).nullable(),
      moveSystems: z.array(z.strictObject({
        id: z.string().min(1).max(128),
        name: z.string().min(1).max(200),
        kind: z.enum(SYSTEM_KINDS),
        role: z.string().max(500).nullable(),
        updatedAtMs: z.number().int().nonnegative(),
      })).min(1).max(200).refine(rows => new Set(rows.map(row => row.id)).size === rows.length)
        .optional().describe("Move all reviewed active memberships and roles from the old unit. Omit to keep them there."),
    }).optional(),
    replacedOn: localDate,
    reason: z.enum(REPLACEMENT_REASONS),
    notes: z
      .string()
      .trim()
      .max(2000)
      .transform((value) => (value === "" ? null : value))
      .nullable()
      .optional(),
    cloneConsumables: z.boolean().default(true),
    cloneHaLinks: z.boolean().default(false),
    existingAssetId: z.string().min(1).nullable().optional(),
    newAsset: assetFields.partial().extend({
      productDetails: z.literal("as_entered").optional()
        .describe("Keep missing make, model, product code and expected life unknown. Omit to inherit them from the old unit."),
    }).optional(),
    idempotencyKey: z.string().min(8).max(200).optional(),
  })
  .refine(
    (value) =>
      (value.existingAssetId != null) !== (value.newAsset !== undefined && value.newAsset !== null),
    {
      message: "choose either a brand-new unit or an existing spare, not both",
      path: ["existingAssetId"],
    },
  ).refine(value => !value.review || (value.review.spare?.id ?? null) === (value.existingAssetId ?? null), {
    message: "Review the selected replacement first.",
  });

export const linkHaEntityInput = z.object({
  fromDevice: z.strictObject({
    deviceId: z.string().min(1).max(240), reviewKey: z.string().regex(/^[a-f0-9]{64}$/),
    lookup: z.string().min(1).max(255),
  }).optional(),
  replaceDevicePrimaryId: z.string().min(1).optional(),
  expectedAccountId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
  assetId: z.string().min(1),
  registryId: z.string().min(1),
  role: z.enum(HA_LINK_ROLES),
  notes: optionalText,
});

export const linkHaDeviceInput = z.object({
  assetId: z.string().min(1),
  deviceId: z.string().min(1),
  role: z.enum(HA_LINK_ROLES).default("primary"),
  notes: optionalText,
});

const reviewedLink = z.object({ accountId: z.string().min(1), targetId: z.string().nullable(),
  state: z.enum(HA_LINK_STATES), changedAtMs: z.number().int().nullable() });

export const unlinkHaInput = z.object({
  expected: reviewedLink.optional(),
  assetId: z.string().min(1),
  linkId: z.string().min(1),
});

export const relinkHaInput = z.object({
  assetId: z.string().min(1),
  linkId: z.string().min(1),
  /** Stable entity registry ID or HA device ID, according to the existing link kind. */
  registryId: z.string().min(1),
  expectedAccountId: z.string().min(1),
  reviewKey: z.string().regex(/^[0-9a-f]{64}$/),
  suggested: z.literal(true).optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
}).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, ...selection }));

export const setLinkStateInput = z.object({
  expected: reviewedLink.optional(),
  assetId: z.string().min(1),
  linkId: z.string().min(1),
  linkState: z.enum(["active", "retired"]),
});

const expectedHouseGroup = z.strictObject({
  accountId: z.string().min(1).max(240),
  group: z.string().min(1).max(64),
  rows: z.array(z.strictObject({
    assetId: z.string().min(1).max(128),
    reviewHash: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1).max(SYSTEM_MEMBER_LIMIT),
}).optional();

const reviewedSystemIds = z.array(z.string().min(1)).max(1000)
  .refine(ids => new Set(ids).size === ids.length);
const reviewedSystem = z.strictObject({
  updatedAtMs: z.number().int().nonnegative(),
  memberAssetIds: reviewedSystemIds,
  locationIds: reviewedSystemIds,
});

export const upsertSystemInput = z.object({
  expectedAccountId: z.string().min(1).max(240).optional(),
  expectedImport: importSystemReviewInput.optional(),
  expectedHouseGroup,
  /** Other active system IDs reviewed for this name. A blank list expects no matches. */
  reviewedActiveNames: z.array(z.string().min(1).max(128)).max(1000)
    .refine(ids => new Set(ids).size === ids.length).optional(),
  coverageSources: z.array(z.strictObject({
    assetId: z.string().min(1).max(128),
    locationId: z.string().min(1).max(128),
  })).max(SYSTEM_MEMBER_LIMIT).optional(),
  systemId: z.string().min(1).nullable().optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
  expectedSymbols,
  // Older editing sessions did not send the original coverage.
  expected: reviewedSystem.partial({ locationIds: true }).optional(),
  name: z.string().trim().min(1).max(200),
  kind: z.enum(SYSTEM_KINDS),
  status: z.enum(SYSTEM_STATUSES).default("active"),
  description: z
    .string()
    .trim()
    .max(2000)
    .transform((value) => (value === "" ? null : value))
    .nullable()
    .optional(),
  members: z
    .array(z.object({ assetId: z.string().min(1), role: optionalText }))
    .max(SYSTEM_MEMBER_LIMIT)
    .default([]),
  locationIds: z.array(z.string().min(1)).max(SYSTEM_LOCATION_LIMIT).default([]),
}).refine(input => !input.expectedAccountId || input.idempotencyKey !== undefined, {
  message: "An account-bound system draft needs a confirmation key.",
});

export const addSystemMembersInput = z.object({
  expectedAccountId: upsertSystemInput.shape.expectedAccountId,
  expectedImport: importSystemReviewInput.optional(),
  expectedHouseGroup,
  expectedTarget: z.strictObject({ name: z.string().min(1).max(200), kind: z.enum(SYSTEM_KINDS) }).optional(),
  systemId: z.string().min(1),
  assetIds: selectedEquipmentIds,
  expectedSymbols,
  idempotencyKey: z.string().min(8).max(200),
});

export const deleteSystemInput = z.strictObject({
  systemId: z.string().min(1),
  expectedAccountId: upsertSystemInput.shape.expectedAccountId.unwrap(),
  expected: reviewedSystem,
});

export type CreateAssetInput = z.infer<typeof createAssetInput>;
export type UpdateAssetInput = z.infer<typeof updateAssetInput>;
export type ReplaceAssetFormInput = z.infer<typeof replaceAssetInput>;
export type UpsertSystemInput = z.infer<typeof upsertSystemInput>;
