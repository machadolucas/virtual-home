import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx, type DbHandle } from "@/db/client";
import { asset, attachment, attachmentLink, procedure, procedureReference, procedureVersion, project } from "@/db/schema";
import { loadProcedureOptions } from "@/server/queries/maintenance/plans";
import { readProcedureStart } from "@/server/queries/maintenance/procedureStart";
import { instructionsFromEquipmentFiles } from "@/server/queries/assets/fileInstructions";
import { testDb } from "../../../helpers/db";

vi.mock("server-only", () => ({}));

let handle: DbHandle;
const audit = { createdAtMs: 1, updatedAtMs: 1 };
beforeEach(() => {
  handle = testDb();
  writeTx(handle.db, db => {
    const unit = { name: "Ventilation unit", category: "hvac" as const, ...audit };
    db.insert(asset).values([
      { ...unit, id: "north", status: "installed" }, { ...unit, id: "south", status: "installed" },
      { ...unit, id: "retired", status: "retired", removedOn: "2026-03-01" },
      { ...unit, id: "planned", status: "planned" }, { ...unit, id: "unfiled", status: "installed" },
    ]).run();
    db.insert(project).values({ id: "unfiled", name: "Ventilation upgrade", kind: "improvement", ...audit }).run();
    db.insert(attachment).values(["old-file", "new-file"].map(id => ({
      id, kind: "pdf" as const, mime: "application/pdf", byteSize: 1, sha256: id,
      storagePath: id + ".pdf", originalFilename: "Ventilation.pdf", ...audit,
    }))).run();
    db.insert(procedure).values({ id: "care", title: "Clean filter", slug: "filter", ...audit }).run();
    db.insert(procedureVersion).values([
      { id: "old", procedureId: "care", version: 1, status: "superseded", ...audit },
      { id: "current", procedureId: "care", version: 2, status: "published", ...audit },
      { id: "draft", procedureId: "care", version: 3, status: "draft", ...audit },
    ]).run();
    db.update(procedure).set({ currentVersionId: "current" }).where(eq(procedure.id, "care")).run();
    db.insert(procedureReference).values([
      { id: "cover", versionId: "old", kind: "manual", label: "Guide", attachmentId: "old-file" },
      { id: "page-one", versionId: "current", kind: "page", label: "Page one", attachmentId: "new-file", pageFrom: 1 },
      { id: "page-two", versionId: "current", kind: "page", label: "Page two", attachmentId: "new-file", pageFrom: 2 },
      { id: "name-only", versionId: "current", kind: "manual", label: "Ventilation.pdf", manualName: "old-file" },
    ]).run();
    db.insert(attachmentLink).values([
      { id: "old-north", attachmentId: "old-file", entityKind: "asset", entityId: "north", role: "manual" },
      { id: "new-south", attachmentId: "new-file", entityKind: "asset", entityId: "south", role: "document" },
      { id: "other-role", attachmentId: "new-file", entityKind: "asset", entityId: "south", role: "manual" },
      { id: "retired-link", attachmentId: "new-file", entityKind: "asset", entityId: "retired", role: "manual" },
      { id: "planned-link", attachmentId: "new-file", entityKind: "asset", entityId: "planned", role: "nameplate" },
      { id: "close-up", attachmentId: "new-file", entityKind: "asset", entityId: "unfiled", role: "close_up" },
      { id: "other-kind", attachmentId: "new-file", entityKind: "project", entityId: "unfiled", role: "document" },
    ]).run();
  });
});
afterEach(() => handle.close());

it("suggests each installed unit once from the cited version, including during version review", () => {
  expect(readProcedureStart(handle.db, "old")).toMatchObject({
    sourceEquipment: null, opened: { id: "old", linkedEquipmentIds: ["north"] },
    current: { id: "current", linkedEquipmentIds: ["south"] },
  });
  expect(readProcedureStart(handle.db, "draft")).toBeNull();
  expect(readProcedureStart(handle.db, "current", "save")?.current?.linkedEquipmentIds).toBeUndefined();
  expect(readProcedureStart(handle.db, "old", "save")?.current?.linkedEquipmentIds).toEqual(["south"]);
  const options = loadProcedureOptions(handle.db, { includeLinkedEquipment: true });
  expect(options[0]?.published).toEqual({ id: "current", version: 2, linkedEquipmentIds: ["south"] });
  expect(loadProcedureOptions(handle.db)[0]?.published).toEqual({ id: "current", version: 2 });

  writeTx(handle.db, db => {
    db.insert(procedure).values({ id: "alternate", title: "Check seals", slug: "seals", ...audit }).run();
    db.insert(procedureVersion).values({ id: "alternate-v1", procedureId: "alternate", version: 1, status: "published", ...audit }).run();
    db.update(procedure).set({ currentVersionId: "alternate-v1" }).where(eq(procedure.id, "alternate")).run();
    db.insert(procedureReference).values({ id: "seal-guide", versionId: "alternate-v1", kind: "manual", label: "Seals", attachmentId: "old-file" }).run();
  });
  const alternatives = loadProcedureOptions(handle.db, { includeLinkedEquipment: true });
  expect(alternatives.map(option => [option.value, option.published?.linkedEquipmentIds])).toEqual([
    ["alternate", ["north"]], ["care", ["south"]],
  ]);
});

it("reflects a just-filed unit, a removed association and a retired unit without choosing a namesake", () => {
  const links = () => readProcedureStart(handle.db, "current")?.opened.linkedEquipmentIds;
  expect(links()).toEqual(["south"]);
  writeTx(handle.db, db => db.insert(attachmentLink).values({
    id: "legacy-link", attachmentId: "new-file", entityKind: "asset", entityId: "north", role: null,
  }).run());
  expect(links()).toEqual(["north", "south"]);
  writeTx(handle.db, db => {
    db.delete(attachmentLink).where(eq(attachmentLink.id, "legacy-link")).run();
    db.update(asset).set({ status: "retired", removedOn: "2026-03-02" }).where(eq(asset.id, "south")).run();
  });
  expect(links()).toBeUndefined();
  expect(readProcedureStart(handle.db, "current")?.sourceEquipment).toBeNull();
});

it("keeps replaced units readable without suggesting them or transferring their filings", () => {
  writeTx(handle.db, db => db.update(asset).set({ replacedByAssetId: "north" }).where(eq(asset.id, "south")).run());
  expect(instructionsFromEquipmentFiles(handle.db, "south")).toHaveLength(1);
  expect(instructionsFromEquipmentFiles(handle.db, "north")).toEqual([]);
  expect(readProcedureStart(handle.db, "current")?.opened.linkedEquipmentIds).toBeUndefined();
  expect(loadProcedureOptions(handle.db, { includeLinkedEquipment: true })[0]?.published?.linkedEquipmentIds).toBeUndefined();
});

it("keeps explicitly authored equipment even when a different installed unit owns a cited file", () => {
  writeTx(handle.db, db => db.update(procedure).set({ sourceAssetId: "retired" }).where(eq(procedure.id, "care")).run());
  const source = readProcedureStart(handle.db, "current");
  expect(source?.sourceEquipment).toEqual({ id: "retired", name: "Ventilation unit" });
  expect(source?.opened).toEqual({ id: "current", version: 2 });
  expect(loadProcedureOptions(handle.db, { includeLinkedEquipment: true })[0]?.published).toEqual(source?.opened);
});

it("offers no linked targets for an archived procedure", () => {
  writeTx(handle.db, db => db.update(procedure).set({ archivedAtMs: 2 }).where(eq(procedure.id, "care")).run());
  expect(readProcedureStart(handle.db, "current")).toMatchObject({ current: null, opened: { id: "current" } });
  expect(readProcedureStart(handle.db, "current")?.opened.linkedEquipmentIds).toBeUndefined();
  expect(loadProcedureOptions(handle.db, { includeLinkedEquipment: true })).toEqual([]);
});

it("lists shared instructions once per unit from actual current citations and live document filings", () => {
  const entries = (unit: string) => instructionsFromEquipmentFiles(handle.db, unit);
  const shared = [{ id: "care", title: "Clean filter", fileId: "new-file", fileName: "Ventilation.pdf",
    pageFrom: 1, pageTo: 3, additionalReferences: 1 }];
  writeTx(handle.db, db => {
    db.update(procedureReference).set({ pageTo: 3 }).where(eq(procedureReference.id, "page-one")).run();
    db.insert(procedureReference).values([
      { id: "duplicate", versionId: "current", kind: "manual", label: "Same pages", attachmentId: "new-file", pageFrom: 1, pageTo: 3 },
      { id: "unpublished", versionId: "draft", kind: "manual", label: "Another file", attachmentId: "old-file" },
    ]).run();
  });
  expect(entries("south")).toEqual(shared);
  expect(entries("retired")).toEqual(shared); // A retired unit can still be read.
  expect(entries("unfiled")).toEqual([]); // Only a close-up and an unrelated project of the same ID.
  expect(entries("north")).toEqual([]); // An identically named file from a superseded/draft version.
  writeTx(handle.db, db => db.insert(attachmentLink).values({
    id: "shared-on-north", attachmentId: "new-file", entityKind: "asset", entityId: "north", role: null,
  }).run());
  expect(entries("north")).toEqual(shared);
  writeTx(handle.db, db => db.delete(attachmentLink).where(eq(attachmentLink.id, "shared-on-north")).run());
  expect(entries("north")).toEqual([]);
  expect(entries("south")).toEqual(shared);
  writeTx(handle.db, db => db.update(procedure).set({ sourceAssetId: "north" }).where(eq(procedure.id, "care")).run());
  expect(entries("south")).toEqual([]);
  writeTx(handle.db, db => db.update(procedure).set({ sourceAssetId: null, archivedAtMs: 2 }).where(eq(procedure.id, "care")).run());
  expect(entries("south")).toEqual([]);
});
