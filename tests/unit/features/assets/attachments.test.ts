/**
 * Integration tests for linking uploaded files to equipment.
 *
 * The bytes themselves are never exercised here — `/api/upload` and `src/server/files/store.ts`
 * own that path and have their own tests. What this file protects is the `attachment_link` write:
 * an asset that does not exist is refused, a role outside the small vocabulary is refused by zod
 * before it ever reaches the database, and removing a link never touches the `attachment` row
 * itself (the same property `maintenance/attachments.ts` guarantees for task photos).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

const mocks = vi.hoisted(() => ({ userId: { current: null as string | null }, revalidate: vi.fn() }));

// `server-only` is a build-time guard for the Next bundler; under Vitest its client entry throws.
vi.mock("server-only", () => ({}));

vi.mock("next/cache", () => ({
  revalidatePath: mocks.revalidate,
  revalidateTag: () => undefined,
}));

vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const;
  }
  return {
    UnauthorizedError,
    requireSession: async () => {
      if (mocks.userId.current === null) throw new UnauthorizedError();
      return { user: { id: mocks.userId.current }, session: { id: "test-session" } };
    },
  };
});

import { writeTx } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { asset, attachment, attachmentLink, auditLog, idempotencyKey } from "@/db/schema";
import { createEquipment, createEquipmentFromFile } from "@/server/actions/assets/equipment";
import { IDEMPOTENCY_RETENTION_MS, runHousekeeping } from "@/worker/jobs/housekeeping";
import { seedUser } from "../../../helpers/db";
import {
  linkAssetAttachment,
  unlinkAssetAttachment,
} from "@/server/actions/assets/attachments";
import {
  expectRefusal,
  makeWorld,
  seedAsset,
  teardown,
  unwrap,
  type World,
} from "../inventory/actionSetup";

let world: World;

beforeEach(() => {
  mocks.revalidate.mockReset();
  world = makeWorld();
  mocks.userId.current = world.user.id;
});

describe("createEquipmentFromFile", () => {
  it("confirms exactly one equipment record and filing after a committed reply fails", async () => {
    const { handle } = world;
    const fileId = seedAttachment({ kind: "pdf", originalFilename: "Gauge manual.pdf" });
    const previous = seedAsset(world);
    const kept = unwrap(await linkAssetAttachment({ assetId: previous, attachmentId: fileId, role: "document" }));
    const input = {
      fileId, name: "  Gauge  ", status: "planned", role: "manual", expectedAccountId: world.user.id, requestId: "fixture-file-first",
    };
    mocks.revalidate.mockImplementationOnce(() => { throw new Error("Fixture interruption after commit"); });
    expect(await createEquipmentFromFile(input)).toMatchObject({ ok: false, error: "internal" });
    const first = handle.db.select().from(asset).where(eq(asset.name, "Gauge")).get()!;
    expect(first).toMatchObject({
      name: "Gauge", category: "appliance", status: "planned", createdBy: world.user.id,
      isVirtual: false, locationId: null, installedOn: null, installedOnPrecision: null, notes: null,
    });
    runHousekeeping({ handle, clock: { now: () => nowMs() + IDEMPOTENCY_RETENTION_MS + 1 }, checkpoint: false });
    const firstLink = handle.db.select().from(attachmentLink).where(eq(attachmentLink.entityId, first.id)).get()!;
    const confirmed = unwrap(await createEquipmentFromFile({ ...input, name: "Gauge" }));
    expect(confirmed).toEqual({ assetId: first.id, linkId: firstLink.id });
    expect(unwrap(await createEquipmentFromFile(input))).toEqual(confirmed);
    for (const change of [{ fileId: "another-file" }, { name: "Other gauge" }, { status: "installed" }, { role: "document" }]) {
      expect(expectRefusal(await createEquipmentFromFile({ ...input, ...change }))).toBe("equipment_from_file_request_conflict");
    }
    const unchanged = handle.db.select().from(attachmentLink).where(eq(attachmentLink.id, kept.linkId)).get();
    expect(unchanged).toMatchObject({ role: "document", entityId: previous });
    const filings = handle.db.select().from(attachmentLink).where(eq(attachmentLink.entityId, first.id)).all();
    expect(filings).toMatchObject([{ attachmentId: fileId, role: "manual" }]);
    expect(handle.db.select().from(asset).all()).toHaveLength(2);
    for (const rowId of [first.id, filings[0]!.id]) {
      expect(handle.db.select().from(auditLog).where(eq(auditLog.entityId, rowId)).all()).toMatchObject([
        { action: "created", actorUserId: world.user.id },
      ]);
    }
    const [receipt] = handle.db.select().from(idempotencyKey).all();
    expect(receipt?.userId).toBe(world.user.id);
    expect(expectRefusal(await createEquipment({ name: "Separate create", category: "other", idempotencyKey: receipt!.key })))
      .toBe("invalid_request");
    const another = seedUser(handle, { username: "other-fixture", name: "Another member" });
    mocks.userId.current = another.id;
    expect(expectRefusal(await createEquipmentFromFile(input))).toBe("filing_account_changed");
    expect(handle.db.select().from(asset).all()).toHaveLength(2);
    const independent = unwrap(await createEquipmentFromFile({ ...input, expectedAccountId: another.id }));
    expect(independent.assetId).not.toBe(first.id);
    expect(independent.linkId).not.toBe(firstLink.id);
    expect(handle.db.select().from(asset).where(eq(asset.id, independent.assetId)).get()?.createdBy).toBe(another.id);
  });

  it("rolls back creation and filing together, and refuses unavailable or unsupported files", async () => {
    const { handle } = world;
    const fileId = seedAttachment();
    const input = { fileId, name: "Fixture pump", status: "installed", role: "nameplate", expectedAccountId: world.user.id, requestId: "fixture-file-rollback" };
    expect(expectRefusal(await createEquipmentFromFile({ ...input, fileId: "removed-file" }))).toBe("document_not_found");
    expect(expectRefusal(await createEquipmentFromFile({ ...input, role: "close_up" }))).toBe("invalid_request");
    const unsupported = seedAttachment();
    writeTx(handle.db, tx => tx.update(attachment).set({ mime: "audio/mpeg", kind: "other" }).where(eq(attachment.id, unsupported)).run());
    expect(expectRefusal(await createEquipmentFromFile({ ...input, fileId: unsupported }))).toBe("unsupported_equipment_file");
    handle.sqlite.exec("CREATE TRIGGER fixture_receipt_failure BEFORE INSERT ON idempotency_key BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    expect(expectRefusal(await createEquipmentFromFile(input))).toBe("internal");
    expect(handle.db.select().from(asset).all()).toEqual([]);
    expect(handle.db.select().from(attachmentLink).all()).toEqual([]);
    expect(handle.db.select().from(auditLog).all()).toEqual([]);
    expect(handle.db.select().from(idempotencyKey).all()).toEqual([]);
    handle.sqlite.exec("DROP TRIGGER fixture_receipt_failure");
    const { assetId, linkId } = unwrap(await createEquipmentFromFile(input));
    expect(handle.db.select().from(attachmentLink).all()).toMatchObject([{ id: linkId, entityId: assetId, role: "nameplate", attachmentId: fileId }]);
  });
});

afterEach(() => {
  mocks.userId.current = null;
  teardown(world);
});

/** A bare `attachment` row, as if `/api/upload` had already staged the file. */
function seedAttachment(input: { kind?: "photo" | "pdf"; originalFilename?: string } = {}): string {
  const id = newId();
  const at = nowMs();
  writeTx(world.handle.db, (tx) => {
    tx.insert(attachment)
      .values({
        id,
        kind: input.kind ?? "photo",
        mime: input.kind === "pdf" ? "application/pdf" : "image/jpeg",
        byteSize: 12_345,
        sha256: `sha-${id}`,
        storagePath: `2026/09/${id}${input.kind === "pdf" ? ".pdf" : ".jpg"}`,
        originalFilename: input.originalFilename ?? "nameplate.jpg",
        hasWebCopy: input.kind !== "pdf",
        createdAtMs: at,
        createdBy: world.user.id,
        updatedAtMs: at,
        updatedBy: world.user.id,
      })
      .run();
  });
  return id;
}

describe("linkAssetAttachment", () => {
  it("links an uploaded file to the asset with the given role", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment({ originalFilename: "close-up.jpg" });

    const { linkId } = unwrap(
      await linkAssetAttachment({ assetId, attachmentId, role: "close_up" }),
    );

    const row = writeTx(world.handle.db, (tx) =>
      tx.select().from(attachmentLink).where(eq(attachmentLink.id, linkId)).get(),
    );
    expect(row).toBeDefined();
    expect(row?.entityKind).toBe("asset");
    expect(row?.entityId).toBe(assetId);
    expect(row?.attachmentId).toBe(attachmentId);
    expect(row?.role).toBe("close_up");
  });

  it("records the actor in the audit log", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment();

    const { linkId } = unwrap(
      await linkAssetAttachment({ assetId, attachmentId, role: "manual" }),
    );

    const entry = writeTx(world.handle.db, (tx) =>
      tx
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.entityTable, "attachment_link"), eq(auditLog.entityId, linkId)))
        .get(),
    );
    expect(entry).toBeDefined();
    expect(entry?.actorUserId).toBe(world.user.id);
    expect(entry?.action).toBe("created");
  });

  it("sets the attachment's caption when one is given", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment();

    unwrap(
      await linkAssetAttachment({
        assetId,
        attachmentId,
        role: "nameplate",
        caption: "Boiler nameplate",
      }),
    );

    const row = writeTx(world.handle.db, (tx) =>
      tx.select().from(attachment).where(eq(attachment.id, attachmentId)).get(),
    );
    expect(row?.caption).toBe("Boiler nameplate");
  });

  it("is a no-op the second time the same file is linked with the same role", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment();

    const first = unwrap(await linkAssetAttachment({ assetId, attachmentId, role: "manual" }));
    const second = unwrap(await linkAssetAttachment({ assetId, attachmentId, role: "manual" }));
    expect(second.linkId).toBe(first.linkId);

    const rows = writeTx(world.handle.db, (tx) =>
      tx.select().from(attachmentLink).where(eq(attachmentLink.attachmentId, attachmentId)).all(),
    );
    expect(rows).toHaveLength(1);
  });

  it("refuses an asset that does not exist", async () => {
    const attachmentId = seedAttachment();
    const error = expectRefusal(
      await linkAssetAttachment({ assetId: newId(), attachmentId, role: "close_up" }),
    );
    expect(error).toBe("not_found");
  });

  it("refuses an attachment that does not exist", async () => {
    const assetId = seedAsset(world);
    const error = expectRefusal(
      await linkAssetAttachment({ assetId, attachmentId: newId(), role: "close_up" }),
    );
    expect(error).toBe("not_found");
  });

  it("refuses a role outside the small vocabulary", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment();
    const error = expectRefusal(
      await linkAssetAttachment({
        assetId,
        attachmentId,
        // Deliberately outside the enum: `action()` takes `unknown`, so this is a runtime check,
        // not a compile-time one — proving the server rejects it even if a caller's types lied.
        role: "receipt" as never,
      }),
    );
    expect(error).toBe("invalid_request");
  });
});

describe("unlinkAssetAttachment", () => {
  it("removes the link but keeps the attachment row", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment();
    unwrap(await linkAssetAttachment({ assetId, attachmentId, role: "document" }));

    unwrap(await unlinkAssetAttachment({ assetId, attachmentId }));

    const link = writeTx(world.handle.db, (tx) =>
      tx
        .select()
        .from(attachmentLink)
        .where(
          and(eq(attachmentLink.attachmentId, attachmentId), eq(attachmentLink.entityId, assetId)),
        )
        .get(),
    );
    expect(link).toBeUndefined();

    const file = writeTx(world.handle.db, (tx) =>
      tx.select().from(attachment).where(eq(attachment.id, attachmentId)).get(),
    );
    expect(file).toBeDefined();
  });

  it("removes the selected filing while keeping the same attachment as a close-up", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment();
    const closeUp = unwrap(await linkAssetAttachment({ assetId, attachmentId, role: "close_up" }));
    const nameplate = unwrap(await linkAssetAttachment({ assetId, attachmentId, role: "nameplate" }));
    expect(expectRefusal(await unlinkAssetAttachment({ assetId, attachmentId }))).toBe("equipment_file_link_ambiguous");
    unwrap(await unlinkAssetAttachment({ assetId, attachmentId, linkId: nameplate.linkId }));
    expect(expectRefusal(await unlinkAssetAttachment({ assetId, attachmentId, linkId: nameplate.linkId }))).toBe("not_found");
    expect(world.handle.db.select().from(attachmentLink).where(eq(attachmentLink.attachmentId, attachmentId)).all())
      .toMatchObject([{ id: closeUp.linkId, role: "close_up" }]);
  });

  it("refuses when there is no such link", async () => {
    const assetId = seedAsset(world);
    const attachmentId = seedAttachment();
    const error = expectRefusal(await unlinkAssetAttachment({ assetId, attachmentId }));
    expect(error).toBe("not_found");
  });
});
