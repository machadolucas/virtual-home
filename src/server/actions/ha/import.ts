"use server";

import { createHash } from "node:crypto";
import { isHaIgnored } from "@/server/services/haReview";
import { revalidatePath } from "next/cache";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, readTx, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import {
  ASSET_CATEGORIES,
  asset,
  assetHaLink,
  haDevice,
  haEntity,
  idempotencyKey,
  location,
  type AssetCategory,
} from "@/db/schema";
import { NotFoundError, ValidationError } from "@/domain/errors";
import { resolveAlert, writeAudit } from "@/domain/inventory";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { insertDeviceLink, insertEntityLink } from "@/server/actions/assets/linkWrites";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { userContext } from "@/server/queries/settings/household";
import { readAreaMappings } from "@/server/queries/ha/registry";
import { importReceiptKey, importSystemReview, importSystemReviewInput, type ImportedUnit } from "@/server/queries/ha/importSystemReview";
import { adoptionIndex, canPairDevice, missingImportDevices } from "@/server/queries/ha/adoption";
import { checkAdoptionRoom, currentAdoptionRoom, readImportBatch } from "@/server/queries/ha/adoptionRooms";
import { importOwners, importReadings, importReviewKey,
  importTargets, isUnifiOnlyDevice, possibleEquipment } from "@/server/queries/ha/importReview";
import { importDeviceInput, importDevicesInput } from "./schemas";

/**
 * "Import & link": turn a cached Home Assistant device into a piece of equipment, or attach it to
 * one that already exists.
 *
 * Everything here reads the registry **cache** — the web process has no socket to HA (§7.1). So
 * this works while HA is down, and what it creates is exactly as fresh as the last sync, which the
 * page states rather than hides.
 *
 * A `service`-type device is HA's word for an integration rather than a thing: it becomes
 * `asset.is_virtual = 1` with no location, which is what §7.2 prescribes.
 */

function isAssetCategory(value: string): value is AssetCategory {
  return (ASSET_CATEGORIES as readonly string[]).includes(value);
}

export const importHaDevice = action(importDeviceInput, async (input, session) => {
  // Inside `mapDomainErrors` so the refusal reaches the screen as `unknown_category` rather than
  // as a generic failure.
  const category = mapDomainErrors((): AssetCategory => {
    if (!isAssetCategory(input.category)) {
      throw new ValidationError("unknown_category", `unknown equipment category ${input.category}`);
    }
    return input.category;
  });

  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      if (input.review && input.review.accountId !== session.user.id) {
        throw new ValidationError("ha_link_account_changed", "Check the account that started the import.");
      }
      if (!input.linkDevice && !input.entities.length) {
        throw new ValidationError("ha_import_empty", "Choose a device or reading to link.");
      }
      if (isHaIgnored(tx, "device", input.deviceId) || input.entities.some(entity => isHaIgnored(tx, "entity", entity.registryId))) throw new ValidationError("item_ignored", "Restore ignored items before importing them.");
      const ctx = userContext(session, tx);
      const at = nowMs();
      const device = tx.select().from(haDevice).where(eq(haDevice.deviceId, input.deviceId)).get();
      if (!device) throw new NotFoundError("ha_device", input.deviceId);
      if (device.removedAtMs !== null) {
        throw new ValidationError(
          "device_removed",
          "that device is no longer in Home Assistant's registry",
        );
      }

      // Check the whole set, even when adding a reading to existing equipment. A second owner
      // can arrive without changing the owner that happens to be listed first.
      const owners = importOwners(tx, [device.deviceId]).get(device.deviceId) ?? [];
      const readings = importReadings(tx, [device.deviceId]);
      if (isUnifiOnlyDevice(device, readings.get(device.deviceId) ?? [])) {
        throw new ValidationError("ha_import_unifi", "UniFi devices are excluded from new equipment imports.");
      }
      if (input.review?.deviceKey) {
        const possible = owners.length ? undefined : possibleEquipment(tx).get(device.deviceId);
        if (input.review.deviceKey !== importReviewKey(device, owners, readings, possible)) {
          throw new ValidationError("ha_import_changed", "Check the current device and equipment links.");
        }
      } else if (owners.length > 1 || (owners[0]?.id ?? null) !== (input.review?.linkedAssetId ?? null)) {
        throw new ValidationError("ha_import_in_use", "Review the existing device links.");
      }

      const isVirtual = input.isVirtual || device.entryType === "service";
      if (input.entities.length) {
        const selected = tx.select({ deviceId: haEntity.deviceId }).from(haEntity)
          .where(inArray(haEntity.registryId, input.entities.map(entity => entity.registryId))).all();
        if (selected.some(entity => entity.deviceId !== device.deviceId)) {
          throw new ValidationError("entity_device_mismatch", "A reading moved to another device.");
        }
      }
      let assetId: string;
      let created: boolean;

      // Existing links can also depend on a confirmed area shown in the picker.
      if (input.review && (input.existingAssetId == null || input.review.deviceKey)) {
        const mapping = device.areaId === null ? undefined : readAreaMappings(tx).get(device.areaId);
        if (input.review.service !== (device.entryType === "service") ||
            input.review.locationId !== (mapping?.locationId ?? null) ||
            input.review.source !== (mapping?.source ?? null)) {
          throw new ValidationError("ha_import_changed", "Check the current device and room.");
        }
      }
      if (input.existingAssetId != null) {
        const [target] = importTargets(tx, input.existingAssetId);
        if (!target) throw new ValidationError("ha_target_inactive", "Choose active equipment.");
        if (input.review?.deviceKey && target.reviewKey !== input.review.targetKey) {
          throw new ValidationError("ha_import_changed", "Review the current equipment.");
        }
        assetId = target.value;
        created = false;
      } else {
        if (!isVirtual && input.locationId && !tx.select({ id: location.id }).from(location)
          .where(eq(location.id, input.locationId)).get()) {
          throw new ValidationError("equipment_location_unavailable", "Choose a current location.");
        }
        assetId = newId();
        created = true;
        tx.insert(asset)
          .values({
            id: assetId,
            name: input.name,
            category,
            manufacturer: input.manufacturer ?? device.manufacturer,
            modelName: input.modelName ?? device.model,
            serialNumber: null,
            productCode: null,
            // A software device has no room, and a physical one gets the confirmed mapping's
            // location when the caller passed it (the form pre-selects it, the user can change it).
            locationId: isVirtual ? null : (input.locationId ?? null),
            parentAssetId: null,
            isVirtual,
            status: "installed",
            // Deliberately no `installed_on`: HA's `first_seen` is when *we* noticed the device,
            // not when it was installed, and recording it as an install date would fabricate
            // history (AGENTS.md rule 6).
            installedOn: null,
            installedOnPrecision: "unknown",
            currency: "EUR",
            notes: null,
            createdAtMs: at,
            createdBy: ctx.actorUserId,
            updatedAtMs: at,
            updatedBy: ctx.actorUserId,
          })
          .run();
      }

      const linkIds: string[] = [];
      if (input.linkDevice && !owners.some(owner => owner.id === assetId && owner.wholeDevice)) {
        linkIds.push(
          insertDeviceLink(tx, ctx, {
            assetId,
            deviceId: device.deviceId,
            importedTitle: created ? input.name : undefined,
            // `primary` is unique per asset, so a device link on an asset that already has a
            // primary entity link would collide. `status` is the honest fallback: the device row
            // says "this hardware", not "this reading".
            role: hasPrimary(tx, assetId) ? "status" : "primary",
            atMs: at,
          }),
        );
      }
      for (const entity of input.entities) {
        linkIds.push(
          insertEntityLink(tx, ctx, {
            assetId,
            registryId: entity.registryId,
            role: entity.role,
            atMs: at,
          }),
        );
      }

      if (!linkIds.length) {
        throw new ValidationError("ha_import_empty", "The whole device is already linked. Choose a reading.");
      }
      resolveAlert(tx, ctx, `ha_link_missing:asset:${assetId}`);
      writeAudit(tx, ctx, {
        entityTable: "asset",
        entityId: assetId,
        action: created ? "created" : "updated",
        summary:
          `${created ? "created from" : "linked to"} Home Assistant device ` +
          `${device.nameByUser ?? device.name ?? device.deviceId} with ${linkIds.length} link(s)`,
      });

      return { assetId, created, linkCount: linkIds.length, isVirtual };
    }),
  );

  revalidatePath("/equipment");
  revalidatePath(`/equipment/${result.assetId}`);
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  return result;
});

type ImportResult = { createdCount: number; linkedCount?: number; skipped: { deviceId: string; reason: string }[] };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Recheck the reviewed chunk and record its receipt in the same transaction. A lost response
 * replays the original counts, even when the new equipment now owns all selected devices. */
export const importHaDevices = action(importDevicesInput, async ({ requestId, selection }, session) => {
  const userId = session.user.id;
  if (selection.accountId !== userId) throw new HttpError(403, "ha_link_account_changed");
  const key = importReceiptKey(userId, requestId);
  const payload = digest(selection);
  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const prior = tx.select().from(idempotencyKey)
        .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
      if (prior) {
        const receipt = JSON.parse(prior.responseJson) as { payload: string; result: ImportResult };
        if (receipt.payload !== payload) throw new HttpError(409, "ha_import_request_conflict");
        return receipt.result;
      }

      // House revisions can move a room to a different floor without changing its ID.
      // Only a new save needs a current room. Replays above keep the original receipt.
      if (selection.reviewedDestination && !currentAdoptionRoom(tx, selection.reviewedDestination)) {
        throw new HttpError(409, "ha_import_destination_changed");
      }
      const ctx = userContext(session, tx);
      const at = nowMs();
      const batch = readImportBatch(tx, selection.devices.map(device => device.deviceId));
      const { mappings, owners, ignoredDevices, catalog, possibleByDevice, readings, devices } = batch;
      const placed = selection.devices.filter(row => row.guided === "place");
      const destination = placed[0]?.placement;
      const room = destination ? checkAdoptionRoom(tx, destination, placed, batch) : undefined;
      const blocked = new Map(room?.blocked.map(row => [row.deviceId, row.reason]));
      const guidedIds = selection.devices.filter(row => row.guided === "ready" || row.guided === "match").map(row => row.deviceId);
      const adoptionFor = guidedIds.length ? adoptionIndex(tx, catalog, readings, guidedIds) : undefined;
      const saved: ImportResult = { createdCount: 0, skipped: [] };
      const units: ImportedUnit[] = [];
      const { skipped } = saved;
      const recordReceipt = () => {
        tx.insert(idempotencyKey).values({
          key, userId, createdAtMs: at, responseJson: JSON.stringify({ payload, result: saved, units }),
        }).run();
        return saved;
      };

      // Pairing is one complete, explicit one-to-one review. Verify both sides
      // before writing the first link. A stale choice can never create a new unit.
      const targetIds = selection.devices.flatMap(row => row.target ? [row.target.assetId] : []);
      if (targetIds.length) {
        const targets = new Map(importTargets(tx, targetIds).map(row => [row.value, row]));
        const missing = missingImportDevices(tx);
        const pairs = selection.devices.map(({ deviceId, deviceKey, mappedLocationId, target }) => {
          const device = devices.get(deviceId);
          const unit = target && targets.get(target.assetId);
          if (!device || !canPairDevice(device, readings, owners, ignoredDevices, missing) ||
              !unit?.canPair || unit.reviewKey !== target?.targetKey ||
              deviceKey !== importReviewKey(device, [], readings, possibleByDevice.get(deviceId))) {
            throw new HttpError(409, "ha_import_changed");
          }
          const mapping = device.areaId === null ? undefined : mappings.get(device.areaId);
          if (mappedLocationId !== (mapping?.source === "confirmed" ? mapping.locationId : null)) {
            throw new HttpError(409, "ha_import_changed");
          }
          return { device, assetId: unit.value };
        });
        for (const { device, assetId } of pairs) {
          const { deviceId } = device;
          const linkId = insertDeviceLink(tx, ctx, { assetId, deviceId, role: "primary", atMs: at });
          writeAudit(tx, ctx, {
            entityTable: "asset", entityId: assetId, action: "updated", requestId,
            summary: `Linked to Home Assistant device ${device.nameByUser ?? device.name ?? deviceId}`,
          });
          units.push({ assetId, deviceId, linkId });
        }
        saved.linkedCount = units.length;
        return recordReceipt();
      }

      for (const selectedDevice of selection.devices) {
        const { deviceId } = selectedDevice;
        const device = devices.get(deviceId);
        const possible = possibleByDevice.get(deviceId);
        const ignored = ignoredDevices.has(deviceId);
        if (selectedDevice.guided === "place") {
          const reason = blocked.get(deviceId);
          if (!room || reason) {
            skipped.push({ deviceId, reason: reason === "changed" ? "ha_import_changed" : "ha_import_room_conflict" });
            continue;
          }
        } else if (selectedDevice.guided && (ignored || owners.has(deviceId)
          || selectedDevice.guided !== adoptionFor?.(deviceId, possible))) {
          skipped.push({ deviceId, reason: "ha_import_changed" });
          continue;
        }
        if (!device) {
          skipped.push({ deviceId, reason: "not_in_registry" });
          continue;
        }
        if (device.removedAtMs !== null) {
          skipped.push({ deviceId, reason: "removed_in_ha" });
          continue;
        }
        if (owners.has(deviceId)) {
          skipped.push({ deviceId, reason: "already_linked" });
          continue;
        }
        const options = readings.get(deviceId) ?? [];
        if (ignored || selectedDevice.entities.some(entity =>
          options.some(row => row.registryId === entity.registryId && row.ignored))) {
          skipped.push({ deviceId, reason: "ignored" });
          continue;
        }
        if (isUnifiOnlyDevice(device, options)) {
          skipped.push({ deviceId, reason: "ha_import_unifi" });
          continue;
        }

        const isVirtual = device.entryType === "service";
        // Check the actual mapping independently of any one-time room. A suggested mapping
        // must never become a placement by itself.
        const mapping = device.areaId === null ? undefined : mappings.get(device.areaId);
        const mappedLocationId = !isVirtual && mapping?.source === "confirmed" ? mapping.locationId : null;
        if (selectedDevice.deviceKey !== importReviewKey(device, [], readings, possible)
          || !!selectedDevice.matchChoice !== !!possible
          || selectedDevice.mappedLocationId !== mappedLocationId) {
          skipped.push({ deviceId, reason: "ha_import_changed" });
          continue;
        }
        if (selectedDevice.entities.some(entity => !options.some(row => row.registryId === entity.registryId))) {
          throw new ValidationError("entity_device_mismatch", "The chosen reading does not belong to this device.");
        }

        // The key above binds this explicit choice to the exact unit, including its room.
        // Never apply category, room or product defaults to equipment the household already filed.
        const existing = selectedDevice.matchChoice === "existing" ? possible : undefined;
        const assetId = existing?.id ?? newId();
        if (!existing) tx.insert(asset)
          .values({
            id: assetId,
            name: device.nameByUser ?? device.name ?? deviceId,
            category: selectedDevice.category ?? selection.category,
            manufacturer: device.manufacturer,
            modelName: device.model,
            serialNumber: null,
            productCode: null,
            locationId: selectedDevice.placement?.value ?? (selection.useMappedLocation ? mappedLocationId : null),
            parentAssetId: null,
            isVirtual,
            status: "installed",
            installedOn: null,
            installedOnPrecision: "unknown",
            currency: "EUR",
            notes: null,
            createdAtMs: at,
            createdBy: ctx.actorUserId,
            updatedAtMs: at,
            updatedBy: ctx.actorUserId,
          })
          .run();

        const linkId = insertDeviceLink(tx, ctx, {
          assetId, deviceId, role: "primary", atMs: at,
          importedTitle: existing ? undefined : device.nameByUser ?? device.name ?? undefined,
        });
        for (const selectedEntity of selectedDevice.entities) {
          insertEntityLink(tx, ctx, {
            assetId,
            registryId: selectedEntity.registryId,
            role: selectedEntity.role,
            atMs: at,
          });
        }
        resolveAlert(tx, ctx, `ha_link_missing:asset:${assetId}`);
        writeAudit(tx, ctx, {
          entityTable: "asset",
          entityId: assetId,
          action: existing ? "updated" : "created",
          summary:
            `${existing ? "linked to" : "created from"} Home Assistant device ${device.nameByUser ?? device.name ?? deviceId} ` +
            `with ${selectedDevice.entities.length} entity link(s) ` +
            `in a bulk import of ${selection.devices.length}`,
        });
        units.push({ assetId, deviceId, linkId });
        if (existing) saved.linkedCount = (saved.linkedCount ?? 0) + 1;
        else saved.createdCount += 1;
      }

      return recordReceipt();
    }),
  );

  revalidatePath("/equipment");
  if (result.linkedCount) revalidatePath("/equipment/[assetId]", "page");
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  return result;
});

/** Load the precise saved units and current system choices only when the member asks to group them. */
export const reviewImportedEquipment = action(importSystemReviewInput, async (input, session) => {
  if (input.accountId !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const review = readTx(getDb().db, tx => importSystemReview(tx, input, nowMs()));
  if (!review) throw new HttpError(409, "ha_import_unavailable");
  return review;
});

/** Does this asset already hold the `primary` role? The partial unique index allows exactly one. */
function hasPrimary(tx: Db, assetId: string): boolean {
  return (
    tx
      .select({ id: assetHaLink.id })
      .from(assetHaLink)
      .where(and(eq(assetHaLink.assetId, assetId), eq(assetHaLink.role, "primary")))
      .get() !== undefined
  );
}
