import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { asset, attachment, attachmentLink, auditLog, documentText, haDevice, idempotencyKey, MANUAL_SHARE_RECEIPT_PREFIX } from "@/db/schema";
import { action, type ActionResult } from "@/server/api/action";
import { fileSharedManual, readManualMatches } from "@/server/actions/manualSharing";
import { manualFileHints, manualsForModel } from "@/server/documents/manualSharing";
import { documentEquipmentTargets, linkDocument } from "@/server/documents/service";
import { equipmentCare, manualScheduleOptions, matchingScheduleUnits } from "@/server/documents/equipmentCare";
import { EXTRACTOR_VERSION } from "@/server/documents/text";
import { equipmentModels } from "@/server/queries/assets/haProduct";
import { readDocumentLibrary } from "@/server/queries/documents";
import { searchRecords } from "@/server/queries/search";
import { fileEquipmentDocument } from "@/server/actions/documents";
import { linkDevice, T0 } from "../ha-bridge/fixtures";
import { IDEMPOTENCY_RETENTION_MS, runHousekeeping } from "@/worker/jobs/housekeeping";
import { fakeClock } from "../../helpers/clock";
import { seedUser, testDb } from "../../helpers/db";

const mocks = vi.hoisted(() => ({ userId: "", revalidate: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => ({ user: { id: mocks.userId } }),
  requireFreshSession: async () => ({ user: { id: mocks.userId } }),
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

function reportedModel(id: string, modelCode: string) {
  writeTx(handle.db, tx => tx.insert(haDevice).values({
    deviceId: id, manufacturer: equipment.manufacturer, model: equipment.modelName, modelCode,
    serialNumber: "SN-987654", firstSeenMs: T0, lastSeenMs: T0,
  }).run());
  linkDevice(handle, { assetId: id, deviceId: id });
}

it("keeps matching marketing names apart by variant in both manual directions and across schedule reviews", async () => {
  const { db } = handle;
  reportedModel("source", "VX-249");
  reportedModel("first", "vx-249");
  reportedModel("second", "VX-249+");
  writeTx(db, tx => {
    tx.update(asset).set({ productCode: "VX-249" }).where(eq(asset.id, "source")).run();
    tx.update(asset).set({ manufacturer: null, modelName: null }).where(eq(asset.id, "first")).run();
    tx.insert(asset).values({ ...equipment, id: "uncoded", productCode: "VX-249" }).run();
    tx.insert(documentText).values({ attachmentId: "file", sha256: "abc", extractorVersion: EXTRACTOR_VERSION,
      status: "ready", pagesJson: JSON.stringify([{ page: 1, text: "Clean the filter every three weeks." }]), updatedAtMs: T0 }).run();
  });
  const input = await review();
  expect(input.targets.map(row => row.assetId)).toEqual(["first"]);
  expect(manualsForModel(db, "first")[0]?.reviewHash).toBe(input.targets[0]?.reviewHash);
  const directory = equipmentModels(db);
  expect(manualsForModel(db, "first", directory)[0]?.reviewHash).toBe(input.targets[0]?.reviewHash);
  expect(manualsForModel(db, "second", directory)).toEqual([]);
  expect(manualsForModel(db, "uncoded", directory)).toEqual([]);
  expect(manualsForModel(db, "second")).toEqual([]);
  expect(manualsForModel(db, "uncoded")).toEqual([]);
  const matches = () => matchingScheduleUnits(db, "source",
    manualScheduleOptions(equipmentCare(db, "source").items, "source", "2026-03-08", T0, "Europe/Helsinki"));
  const previous = matches();
  expect(previous.map(match => match.id)).toEqual(["first"]);
  writeTx(db, tx => tx.update(haDevice).set({ modelCode: "VX-250" }).run());
  expect(matches().find(row => row.id === "first")?.review).not.toBe(previous[0]!.review);
  expect(await fileSharedManual(input)).toMatchObject({ ok: false, error: "manual_matches_changed" });
  expect(rows()).toHaveLength(1);
});

it("offers an exact model from the filename and checks the suggestion again before saving", async () => {
  const { db } = handle;
  reportedModel("first", "VX-249");
  reportedModel("second", "VX-249+");
  writeTx(db, tx => {
    tx.delete(attachmentLink).run();
    tx.update(attachment).set({ kind: "manual", originalFilename: "guide_VX-249.pdf" }).run();
  });
  const file = db.select().from(attachment).get()!;
  const units = documentEquipmentTargets(db);
  const models = equipmentModels(db);
  const hints = (filename: string, caption: string | null = null) =>
    manualFileHints({ ...file, originalFilename: filename, caption }, models, units);
  expect(hints(file.originalFilename)).toMatchObject([{ id: "first", source: "filename" }]);
  expect(hints("guide-vx-249.pdf")).toMatchObject([{ id: "first", source: "filename" }]);
  expect(hints("Guide.pdf", "VX-249+ handbook")).toMatchObject([{ id: "second", source: "title" }]);
  for (const filename of ["XVX-249.pdf", "VX-249E.pdf", "VX-249.2.pdf", "VX-249-H.pdf", "X-25.pdf", "SN-987654.pdf"]) {
    expect(hints(filename)).toEqual([]);
  }
  const input = { attachmentId: file.id, assetId: "first", role: "manual", expectedAccountId: mocks.userId,
    modelReview: hints(file.originalFilename)[0]!.review };
  expect(await fileEquipmentDocument({ ...input, expectedAccountId: "other" })).toMatchObject({ ok: false, error: "filing_account_changed" });
  writeTx(db, tx => tx.update(asset).set({ name: "Kitchen fan" }).where(eq(asset.id, "first")).run());
  expect(await fileEquipmentDocument(input)).toMatchObject({ ok: false, error: "manual_hint_changed" });
  expect(rows()).toHaveLength(0);
  const [updated] = manualFileHints(file, models, documentEquipmentTargets(db));
  const save = () => fileEquipmentDocument({ ...input, modelReview: updated!.review });
  expect(success(await save())).toEqual(success(await save()));
  expect(rows()).toHaveLength(1);
});

it("finds linked manuals in both search surfaces from mixed equipment clues without exposing serial numbers", () => {
  const { db } = handle;
  reportedModel("source", "VX-249");
  const library = (query: string) => readDocumentLibrary(db, { query, page: 1, manualsOnly: true }).rows;
  const global = (query: string) => searchRecords(db, query, { kind: "documents" })[0]?.hits ?? [];
  expect(library("VX-249 Fixture")).toMatchObject([{ id: "file" }]);
  expect(global("Fixture VX-249")).toMatchObject([{ id: "file" }]);
  expect(library("SN-987654")).toEqual([]);
  expect(global("SN-987654")).toEqual([]);
  expect(JSON.stringify(documentEquipmentTargets(db))).not.toContain("SN-987654");
});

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
  for (const id of ["planned", "retired", "variant", "suffix", "other", "filed", "source", "missing",
    "to0", "to1", "to2", "to3", "to4", "to5"]) expect(manualsForModel(handle.db, id)).toEqual([]);
  const input = await review();
  expect(success(await fileSharedManual({ ...input, targets: input.targets.slice(0, 1) })).links)
    .toMatchObject([{ entityId: "first", role: "manual" }]);
  expect(rows().find(row => row.entityId === "filed")?.role).toBe("receipt");
  expect(rows().some(row => row.entityId === "second")).toBe(false);
  expect(handle.db.select().from(asset).where(eq(asset.id, "first")).get()).toMatchObject({ notes: null, serialNumber: null });
  expect(handle.db.select().from(attachment).all()).toMatchObject([{ kind: "pdf", houseDocumentType: "general" }]);
  expect(success(await readManualMatches(scope()))).toMatchObject([{ units: [{ assetId: "second" }] }]);
});

it("offers the same saved manual once on a later unit and files the reviewed copy without transferring history", async () => {
  const { db } = handle;
  writeTx(db, tx => {
    linkDocument(tx, mocks.userId, { attachmentId: "file", entityKind: "asset", entityId: "second", role: "manual" });
    tx.insert(asset).values({ ...equipment, name: "B", id: "later" }).run();
  });
  const suggestions = manualsForModel(db, "later");
  expect(suggestions).toMatchObject([{ id: "file", originalFilename: "Guide.pdf", sourceDetail: "Demo X-25" }]);
  expect(suggestions[0]).not.toHaveProperty("sha256");
  expect(JSON.stringify(suggestions)).not.toContain("Only this unit");
  const { sourceLinkId, reviewHash } = suggestions[0]!;
  const fromReader = await review();
  expect(fromReader.sourceLinkId).toBe(sourceLinkId);
  expect(fromReader.targets).toContainEqual({ assetId: "later", reviewHash });
  const request = { ...scope(), requestId: "from-equipment", sourceLinkId, targets: [{ assetId: "later", reviewHash }] };
  expect(rows()).toHaveLength(2);
  expect(success(await fileSharedManual(request)).links).toMatchObject([{ entityId: "later", role: "manual" }]);
  expect(manualsForModel(db, "later")).toEqual([]);
  expect(success(await fileSharedManual(request)).links).toHaveLength(1);
  expect(rows()).toHaveLength(3);
  expect(db.select().from(attachment).all()).toHaveLength(1);
  expect(db.select().from(asset).where(eq(asset.id, "later")).get()).toMatchObject({ name: "B", serialNumber: null, notes: null });
});

it("distinguishes manuals with the same title and rejects a renamed or retired source before filing", async () => {
  const { db } = handle;
  writeTx(db, tx => {
    const guide = tx.select().from(attachment).get()!;
    tx.insert(attachment).values({ ...guide, id: "image", sha256: "def", storagePath: "fixture/cover.png",
      originalFilename: "cover.png", mime: "image/png", caption: "Guide.pdf" }).run();
    linkDocument(tx, mocks.userId, { attachmentId: "image", entityKind: "asset", entityId: "source", role: "manual" });
  });
  const choices = manualsForModel(db, "first");
  expect(choices.map(item => item.originalFilename).sort()).toEqual(["Guide.pdf", "cover.png"]);
  const { sourceLinkId, reviewHash } = choices.find(item => item.id === "file")!;
  const request = { ...scope(), requestId: "changed-manual", sourceLinkId, targets: [{ assetId: "first", reviewHash }] };
  writeTx(db, tx => tx.update(attachment).set({ caption: "Different manual" }).where(eq(attachment.id, "file")).run());
  expect(await fileSharedManual(request)).toMatchObject({ error: "manual_matches_changed" });
  writeTx(db, tx => {
    tx.update(attachment).set({ caption: null }).where(eq(attachment.id, "file")).run();
    tx.update(asset).set({ status: "retired", removedOn: "2026-03-02" }).where(eq(asset.id, "source")).run();
  });
  expect(manualsForModel(db, "first")).toEqual([]);
  expect(await fileSharedManual(request)).toMatchObject({ error: "manual_matches_changed" });
  expect(rows()).toHaveLength(2);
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
