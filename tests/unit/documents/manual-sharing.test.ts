import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { asset, attachment, attachmentLink, auditLog, idempotencyKey, MANUAL_SHARE_RECEIPT_PREFIX } from "@/db/schema";
import { action, type ActionResult } from "@/server/api/action";
import { fileSharedManual, readManualMatches } from "@/server/actions/manualSharing";
import { linkDocument } from "@/server/documents/service";
import { IDEMPOTENCY_RETENTION_MS, runHousekeeping } from "@/worker/jobs/housekeeping";
import { fakeClock } from "../../helpers/clock";
import { seedUser, testDb } from "../../helpers/db";

const mocks = vi.hoisted(() => ({ userId: "", revalidate: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => ({ user: { id: mocks.userId } }),
  UnauthorizedError: class extends Error {},
}));

let handle: DbHandle;
const equipment = {
  name: "Fixture filter", manufacturer: "Demo", modelName: "X-25", category: "appliance", status: "installed",
  createdAtMs: 1, updatedAtMs: 1,
} as const;
const scope = () => ({ fileId: "file", expectedAccountId: mocks.userId });
const rows = () => handle.db.select().from(attachmentLink).all();
function success<T>(result: ActionResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.data;
}
async function review() {
  const [group] = success(await readManualMatches(scope()));
  return { ...scope(), sourceLinkId: group!.sourceLinkId, requestId: "review-request",
    targets: group!.units.map(({ assetId, reviewHash }) => ({ assetId, reviewHash })) };
}
beforeEach(() => {
  mocks.revalidate.mockReset();
  handle = testDb();
  setDbForTests(handle);
  mocks.userId = seedUser(handle, { name: "Reader", username: "reader" }).id;
  writeTx(handle.db, db => {
    db.insert(attachment).values({
      id: "file", kind: "pdf", mime: "application/pdf", byteSize: 130, sha256: "abc", storagePath: "fixture/manual.pdf",
      originalFilename: "Guide.pdf", houseDocumentType: "general", createdAtMs: 1, updatedAtMs: 1,
    }).run();
    db.insert(asset).values([
      { ...equipment, id: "source", serialNumber: "Only this unit", notes: "Keep private to the original" },
      { ...equipment, id: "first", name: "A", manufacturer: " demo ", modelName: "x-25" },
      { ...equipment, id: "second", name: "B" },
    ]).run();
    linkDocument(db, mocks.userId, { attachmentId: "file", entityKind: "asset", entityId: "source", role: "manual" });
  });
});
afterEach(() => { setDbForTests(null); handle.close(); });

it("offers only installed exact products with no other filing and links only the chosen unit", async () => {
  writeTx(handle.db, db => {
    db.insert(asset).values([
      { ...equipment, id: "planned", status: "planned" },
      { ...equipment, id: "retired", status: "retired", removedOn: "2026-01-05" },
      { ...equipment, id: "variant", modelName: "X25" },
      { ...equipment, id: "suffix", modelName: "X-25+" },
      { ...equipment, id: "other", manufacturer: "Another" },
      { ...equipment, id: "filed" },
    ]).run();
    linkDocument(db, mocks.userId, { attachmentId: "file", entityKind: "asset", entityId: "filed", role: "receipt" });
    for (const [i, values] of [{ manufacturer: null }, { manufacturer: "Generic" }, { modelName: "N/A" },
      { modelName: "   " }, { modelName: "Unknown" }, { modelName: "—" }].entries()) {
      db.insert(asset).values(["from", "to"].map(name => ({ ...equipment, ...values, id: name + i }))).run();
      linkDocument(db, mocks.userId, { attachmentId: "file", entityKind: "asset", entityId: "from" + i, role: "manual" });
    }
  });
  expect(success(await readManualMatches(scope()))).toMatchObject([
    { sourceName: equipment.name, product: "Demo X-25", units: [{ assetId: "first" }, { assetId: "second" }] },
  ]);
  const input = await review();
  expect(success(await fileSharedManual({ ...input, targets: input.targets.slice(0, 1) })).links)
    .toMatchObject([{ entityId: "first", role: "manual" }]);
  expect(rows().find(row => row.entityId === "filed")?.role).toBe("receipt");
  expect(rows().some(row => row.entityId === "second")).toBe(false);
  expect(handle.db.select().from(asset).where(eq(asset.id, "first")).get()).toMatchObject({ notes: null, serialNumber: null });
  expect(handle.db.select().from(attachment).all()).toMatchObject([{ kind: "pdf", houseDocumentType: "general" }]);
  expect(success(await readManualMatches(scope()))).toMatchObject([{ units: [{ assetId: "second" }] }]);
});

it("validates the account and checks every target and the original source again before writing", async () => {
  const input = await review();
  const refusal = { ok: false, error: "manual_matches_changed" };
  const guest = { ...input, expectedAccountId: "other-reader" };
  expect(await readManualMatches({ ...scope(), expectedAccountId: guest.expectedAccountId })).toMatchObject({ error: "filing_account_changed" });
  expect(await fileSharedManual(guest)).toMatchObject({ error: "filing_account_changed" });
  expect(await fileSharedManual({ ...input, targets: [input.targets[0], input.targets[0]] })).toMatchObject({ error: "invalid_request" });
  const change = (patch: Partial<typeof asset.$inferInsert>) =>
    writeTx(handle.db, db => db.update(asset).set(patch).where(eq(asset.id, "second")).run());
  for (const patch of [{ modelName: "X-26" }, { status: "planned" }, { name: "Moved" }] as const) {
    change(patch);
    expect(await fileSharedManual(input)).toMatchObject(refusal);
    expect(rows()).toHaveLength(1);
    change({ modelName: equipment.modelName, name: "B", status: "installed" });
  }
  const conflict = writeTx(handle.db, db => linkDocument(db, mocks.userId, {
    attachmentId: "file", entityKind: "asset", entityId: "second", role: "nameplate",
  }));
  expect(await fileSharedManual(input)).toMatchObject(refusal);
  expect(rows().find(row => row.entityId === "second")?.role).toBe("nameplate");
  writeTx(handle.db, db => {
    db.delete(attachmentLink).where(eq(attachmentLink.id, conflict.id)).run();
    db.update(attachmentLink).set({ role: "document" }).where(eq(attachmentLink.id, input.sourceLinkId)).run();
  });
  expect(success(await readManualMatches(scope()))).toEqual([]);
  expect(await fileSharedManual(input)).toMatchObject(refusal);
  expect(rows()).toHaveLength(1);
});

it("confirms interrupted filings once and respects later edits or removals, even after housekeeping", async () => {
  const input = await review();
  mocks.revalidate.mockImplementationOnce(() => { throw new Error("Fixture interruption"); });
  expect(await fileSharedManual(input)).toMatchObject({ error: "internal" });
  expect(rows()).toHaveLength(3);
  expect(success(await fileSharedManual(input)).links).toHaveLength(2);
  expect(mocks.revalidate).toHaveBeenCalledWith("/equipment/first");
  expect(mocks.revalidate).toHaveBeenCalledWith("/equipment/second");
  expect(success(await readManualMatches(scope()))).toEqual([]);
  expect(await fileSharedManual({ ...input, targets: input.targets.slice(1) })).toMatchObject({ error: "manual_request_changed" });
  const generic = action(z.object({ idempotencyKey: z.string() }), () => "another operation");
  const key = handle.db.select().from(idempotencyKey).get()!.key;
  expect(key.startsWith(MANUAL_SHARE_RECEIPT_PREFIX)).toBe(true);
  expect(await generic({ idempotencyKey: key })).toMatchObject({ error: "invalid_request" });
  writeTx(handle.db, db => {
    db.delete(attachmentLink).where(eq(attachmentLink.entityId, "first")).run();
    db.update(attachmentLink).set({ role: "document" }).where(eq(attachmentLink.entityId, "second")).run();
  });
  runHousekeeping({ handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
  expect(success(await fileSharedManual(input)).links).toMatchObject([{ entityId: "second", role: "document" }]);
  expect(rows()).toHaveLength(2);
  expect(handle.db.select().from(auditLog).all().filter(row => row.entityTable === "attachment_link")).toHaveLength(3);
});
