import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { eq } from "drizzle-orm";
import { writeTx, type DbHandle } from "@/db/client";
import { asset, attachment, attachmentLink, completion, maintenanceOccurrence, serviceBooking, serviceProvider, SERVICE_DOCUMENT_KINDS, serviceDocument } from "@/db/schema";
import { documentText } from "@/db/schema/documentText";
import { documentMetadataInput, changeEquipmentFileType, linkDocument, markDocumentManual, saveServiceDocument, serviceRecordTargets, updateDocumentMetadata } from "@/server/documents/service";
import { EXTRACTOR_VERSION, readDocumentText } from "@/server/documents/text";
import { equipmentServicePaperwork, providerPaperwork, visitPaperwork, readDocumentLibrary } from "@/server/queries/documents";
import { searchRecords } from "@/server/queries/search";
import { seedUser, testDb } from "../../helpers/db";
let handle: DbHandle; let actor: string;
beforeEach(() => {
  handle = testDb(); actor = seedUser(handle,{username:"reader",name:"Reader"}).id;
  writeTx(handle.db, db => {
    db.insert(attachment).values({id:"manual",kind:"pdf",mime:"application/pdf",byteSize:100,sha256:"abc",storagePath:"2026/01/manual.pdf",originalFilename:"Manual.pdf",caption:"Old title",createdAtMs:1,updatedAtMs:1}).run();
    db.insert(asset).values({id:"unit",name:"Synthetic equipment",category:"appliance",status:"planned",createdAtMs:1,updatedAtMs:1}).run();
  });
});
afterEach(() => handle.close());
describe("document authoring", () => {
  it("patches only supplied fields and rejects stale changes", () => {
    const updated = writeTx(handle.db, db => updateDocumentMetadata(db,actor,{id:"manual",expectedUpdatedAtMs:1,caption:null}));
    const row = handle.db.select().from(attachment).where(eq(attachment.id,"manual")).get()!;
    expect(row.caption).toBeNull(); expect(row.originalFilename).toBe("Manual.pdf"); expect(updated.updatedAtMs).toBeGreaterThan(1);
    expect(() => writeTx(handle.db,db => updateDocumentMetadata(db,actor,{id:"manual",expectedUpdatedAtMs:1,caption:"Lost edit"}))).toThrow();
    expect(documentMetadataInput.safeParse({id:"manual",expectedUpdatedAtMs:1,originalFilename:""}).success).toBe(false);
  });
  it("files an existing document as a manual without replacing metadata or its earlier equipment link", () => {
    const link = writeTx(handle.db, db => linkDocument(db, actor, { attachmentId: "manual", entityKind: "asset", entityId: "unit" }));
    const manuals = () => readDocumentLibrary(handle.db, { manualsOnly: true, query: "", page: 1 }).rows;
    expect(manuals()).toHaveLength(0);
    const mark = () => writeTx(handle.db, db => markDocumentManual(db, actor, "manual"));
    const first = mark();
    expect(mark()).toEqual(first);
    expect(first).toMatchObject({ id: "manual", kind: "manual", caption: "Old title", originalFilename: "Manual.pdf", mime: "application/pdf" });
    expect(manuals().map(row => row.id)).toEqual(["manual"]);
    expect(handle.db.select().from(attachmentLink).all()).toMatchObject([{ id: link.id, role: "document" }]);
  });
  it("validates link targets and deduplicates repeated linking", () => {
    const input = {attachmentId:"manual",entityKind:"asset" as const,entityId:"unit"};
    const first = writeTx(handle.db,db=>linkDocument(db,actor,input));
    const second = writeTx(handle.db,db=>linkDocument(db,actor,input));
    expect(second).toEqual(first); expect(handle.db.select().from(attachmentLink).all()).toHaveLength(1);
    expect(() => writeTx(handle.db,db=>linkDocument(db,actor,{...input,entityId:"missing"}))).toThrow();
  });
  it("changes the equipment link in place, guards stale edits, and preserves a pre-existing destination on retry", () => {
    const base = { attachmentId: "manual", entityKind: "asset" as const, entityId: "unit" };
    const source = writeTx(handle.db, db => linkDocument(db, actor, base));
    const input = { linkId: source.id, attachmentId: "manual", equipmentId: "unit", expectedRole: "document" as const, role: "manual" as const };
    const change = (params: Parameters<typeof changeEquipmentFileType>[2]) =>
      writeTx(handle.db, db => changeEquipmentFileType(db, actor, params));
    const links = () => handle.db.select().from(attachmentLink).all();
    const manuals = () => readDocumentLibrary(handle.db, { manualsOnly: true, query: "", page: 1 }).rows.map(row => row.id);
    expect(manuals()).toEqual([]);
    expect(change(input)).toEqual(source);
    expect(change(input)).toEqual(source);
    expect(manuals()).toEqual(["manual"]);
    expect(() => change({ ...input, role: "nameplate" })).toThrow("equipment_file_type_changed");

    const destination = writeTx(handle.db, db => {
      db.insert(asset).values({ id: "other", name: "Other unit", category: "appliance", status: "planned", createdAtMs: 1, updatedAtMs: 1 }).run();
      linkDocument(db, actor, { ...base, entityId: "other", role: "document" });
      linkDocument(db, actor, { ...base, role: "close_up" });
      return linkDocument(db, actor, { ...base, role: "nameplate" });
    });
    const retained = links().filter(link => link.id !== source.id);
    const merge = { ...input, expectedRole: "manual" as const, role: "nameplate" as const };
    expect(change(merge)).toEqual(destination);
    expect(change(merge)).toEqual(destination);
    expect(links()).toEqual(retained);
    expect(manuals()).toEqual([]);
    expect(handle.db.select().from(attachment).all()).toMatchObject([{ id: "manual", kind: "pdf", originalFilename: "Manual.pdf" }]);
  });
  it("requires the same related record for every document type and preserves an unknown currency on a legacy edit", () => {
    const input = { attachmentId: null, assetId: null, bookingId: null, completionId: null, providerId: null };
    for (const kind of SERVICE_DOCUMENT_KINDS) {
      expect(() => writeTx(handle.db, db => saveServiceDocument(db, actor, { kind, ...input }))).toThrow();
      const saved = writeTx(handle.db, db => saveServiceDocument(db, actor, { kind, ...input, assetId: "unit" }));
      const row = handle.db.select().from(serviceDocument).where(eq(serviceDocument.id, saved.id)).get()!;
      expect(row).toMatchObject({ kind, currency: "EUR", assetId: "unit", attachmentId: null, amountCents: null });
    }
    const row = handle.db.select().from(serviceDocument).get()!;
    writeTx(handle.db, db => {
      db.update(serviceDocument).set({ currency: null }).where(eq(serviceDocument.id, row.id)).run();
      saveServiceDocument(db, actor, { ...input, id: row.id, kind: row.kind, expectedUpdatedAtMs: row.updatedAtMs, assetId: "unit", notes: "Filed" });
    });
    expect(handle.db.select().from(serviceDocument).where(eq(serviceDocument.id, row.id)).get()).toMatchObject({ notes: "Filed", currency: null });
  });
  it("names visits and completed work with the task, provider, reference and known date precision", () => {
    const audit = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(handle.db, db => {
      db.insert(serviceProvider).values({ id: "crew", name: "Fixture Repairs", ...audit }).run();
      db.insert(maintenanceOccurrence).values({ id: "visit-task", title: "Check the lamp", source: "manual", status: "due",
        assetId: "unit", dueDate: "2026-03-15", originalDueDate: "2026-03-15", assignmentMode: "shared", ...audit }).run();
      db.insert(serviceBooking).values({ id: "visit", occurrenceId: "visit-task", providerId: "crew", requestedAtMs: 1,
        scheduledLocalDate: "2026-03-15", reference: "VISIT-42", status: "confirmed", ...audit }).run();
      db.insert(completion).values({ id: "done", requestId: "req", occurrenceId: "visit-task", performedByUserId: actor,
        completedLocalDate: "2026-03-15", completedAtMs: 1, completedAtPrecision: "month", outcome: "partial", ...audit }).run();
    });
    const targets = serviceRecordTargets(handle.db);
    expect(targets.bookings).toMatchObject([{ id: "visit", assetId: "unit", detail: expect.stringContaining("Synthetic equipment"), name: "Check the lamp · Fixture Repairs · VISIT-42 · 15 Mar 2026 · confirmed" }]);
    expect(targets.completions).toMatchObject([{ id: "done", assetId: "unit", detail: expect.stringContaining("Synthetic equipment"), name: "Check the lamp · Mar 2026 · Partly done" }]);
  });
  it("requires a real service association and never creates completion", () => {
    const input = {kind:"invoice" as const,attachmentId:"manual",providerId:null,assetId:null,bookingId:null,completionId:null};
    expect(()=>writeTx(handle.db,db=>saveServiceDocument(db,actor,input))).toThrow();
    const result = writeTx(handle.db,db=>saveServiceDocument(db,actor,{...input,assetId:"unit"}));
    expect(handle.db.select().from(serviceDocument).where(eq(serviceDocument.id,result.id)).get()?.attachmentId).toBe("manual");
  });
});
describe("bounded document text", () => {
  it("reports pending extraction and prevents reads of unknown records", () => {
    expect(readDocumentText(handle.db,"manual").status).toBe("pending");
    expect(()=>readDocumentText(handle.db,"missing")).toThrow();
  });
  it("indexes document titles and treats LIKE metacharacters literally", () => {
    expect(searchRecords(handle.db,"Manual",{kind:"documents"}).flatMap(g=>g.hits).some(h=>h.id==="manual")).toBe(true);
    expect(searchRecords(handle.db,"%_",{kind:"documents"}).flatMap(g=>g.hits)).toHaveLength(0);
  });
  it("returns a bounded page with continuations and invalidates changed hashes", () => {
    writeTx(handle.db,db=>db.insert(documentText).values({attachmentId:"manual",sha256:"abc",extractorVersion:EXTRACTOR_VERSION,status:"ready",pagesJson:JSON.stringify([{page:1,text:"abcdefghij"},{page:2,text:"second"}]),updatedAtMs:2}).run());
    expect(readDocumentText(handle.db,"manual",{maxChars:4})).toMatchObject({text:"abcd",nextOffset:4,nextPage:2});
    expect(readDocumentText(handle.db,"manual",{maxChars:4,offset:8})).toMatchObject({text:"ij",nextOffset:null});
    writeTx(handle.db,db=>db.update(attachment).set({sha256:"changed"}).where(eq(attachment.id,"manual")).run());
    expect(readDocumentText(handle.db,"manual").status).toBe("pending");
  });
});

describe("document library discovery", () => {
  it("finds linked manuals independently of filenames and text extraction", () => {
    writeTx(handle.db, (db) => {
      db.update(asset).set({ name: "Kellarin kuivain", manufacturer: "Fixture Maker", modelName: "D-125" })
        .where(eq(asset.id, "unit")).run();
      db.insert(asset).values({
        id: "spare", name: "Spare dehumidifier", category: "appliance", status: "planned",
        manufacturer: "Fixture Maker", modelName: "D-125", createdAtMs: 1, updatedAtMs: 1,
      }).run();
      linkDocument(db, actor, { attachmentId: "manual", entityKind: "asset", entityId: "unit", role: "manual" });
      linkDocument(db, actor, { attachmentId: "manual", entityKind: "asset", entityId: "unit", role: "document" });
      linkDocument(db, actor, { attachmentId: "manual", entityKind: "asset", entityId: "spare", role: "manual" });
      const files = [
        { id: "generic", originalFilename: "D-125 invoice.pdf", kind: "pdf", sha256: "generic" },
        { id: "legacy", originalFilename: "Historical handbook.pdf", kind: "manual", sha256: "legacy" },
      ] as const;
      db.insert(attachment).values(files.map((file) => ({
        ...file, mime: "application/pdf", byteSize: 1,
        storagePath: `test/${file.id}.pdf`, createdAtMs: 1, updatedAtMs: 1,
      }))).run();
      saveServiceDocument(db, actor, {
        kind: "invoice", attachmentId: null, documentNo: "D-125 service invoice",
        providerId: null, assetId: "unit", bookingId: null, completionId: null,
      });
    });

    const ids = (query: string, manualsOnly = true) => readDocumentLibrary(handle.db, {
      query, manualsOnly, page: 1,
    }).rows.map((row) => row.id);
    expect(ids("Kellarin kuivain")).toEqual(["manual"]);
    expect(ids("Fixture Maker D-125")).toEqual(["manual"]);
    expect(ids("Manual.pdf")).toEqual(["manual"]);
    expect(ids("")).toEqual(["legacy", "manual"]);
    expect(ids("D-125", false)).toHaveLength(3);
    const library = readDocumentLibrary(handle.db, { query: "D-125", manualsOnly: true, page: 1 });
    expect(library.rows[0]).toMatchObject({
      name: "Old title", manual: true, equipmentNames: ["Kellarin kuivain", "Spare dehumidifier"],
    });
    const global = searchRecords(handle.db, "Fixture Maker D-125", { kind: "documents", limit: 1 });
    expect(global[0]).toMatchObject({
      hasMore: true, hits: [{ label: "D-125 service invoice" }],
    });
    expect(searchRecords(handle.db, "Fixture Maker D-125", { kind: "documents", offset: 1 })[0]).toMatchObject({
      hits: [{ id: "manual", href: "/documents/manual" }],
    });
  });

  it("combines a file's title, type and one unit without mixing other filings or inventing page matches", () => {
    writeTx(handle.db, db => {
      db.update(attachment).set({ originalFilename: "Scan42.pdf", caption: "Käyttöohje" }).run();
      db.update(asset).set({ name: "Kellarin kuivain", manufacturer: "Fixture", modelName: "D-125" }).run();
      db.insert(asset).values({ id: "spare", name: "Attic fan", category: "other", status: "planned",
        manufacturer: "Fixture", modelName: "D-128", createdAtMs: 1, updatedAtMs: 1 }).run();
      const base = { attachmentId: "manual", entityKind: "asset" as const };
      linkDocument(db, actor, { ...base, entityId: "unit", role: "manual" });
      linkDocument(db, actor, { ...base, entityId: "unit", role: "document" });
      linkDocument(db, actor, { ...base, entityId: "spare", role: "nameplate" });
    });
    const library = (query: string) => readDocumentLibrary(handle.db, { query, manualsOnly: true, page: 1 }).rows;
    const header = (query: string) => searchRecords(handle.db, query, { kind: "documents", limit: 1 });
    for (const query of ["Kuivain MANUAL", "pdf d-125 scan42", "kayttoohje   kellarin", "nameplate Fan"]) {
      const equipment = query.includes("Fan") ? "Attic fan" : "Kellarin kuivain";
      expect(library(query)).toMatchObject([{ id: "manual", matchingEquipment: expect.stringContaining(equipment) }]);
      expect(header(query)).toMatchObject([{ hasMore: false, hits: [{ id: "manual",
        secondary: expect.stringContaining(equipment), href: "/documents/manual" }] }]);
    }
    for (const query of ["nameplate D-125", "fan manual", "kuivain fan", "d-128 kellarin", "scan%42", "scan_2"]) {
      expect(library(query)).toEqual([]);
      expect(header(query)).toEqual([]);
    }
    expect(readDocumentLibrary(handle.db, { query: "manual kuivain", filesForEquipmentId: "unit", page: 1, manualsOnly: false }).rows).toEqual([]);
  });

  it("files on the serviced unit and keeps issuer, booked desk and performer distinct, including on correction", () => {
    const audit = { createdAtMs: 1, updatedAtMs: 1 };
    const db = handle.db;
    writeTx(db, tx => {
      tx.insert(asset).values({ id: "new", name: "Synthetic equipment", modelName: "Second", category: "appliance", status: "installed", ...audit }).run();
      tx.update(asset).set({ replacedByAssetId: "new", modelName: "First" }).where(eq(asset.id, "unit")).run();
      for (const id of ["desk", "installer", "issuer"]) tx.insert(serviceProvider).values({ id, name: id, ...audit }).run();
      for (const id of ["old", "new"]) {
        tx.insert(maintenanceOccurrence).values({ id, title: "Check seal", source: "manual", status: "due",
          assetId: "new", dueDate: "2026-03-15", originalDueDate: "2026-03-15", assignmentMode: "shared", ...audit }).run();
        tx.insert(completion).values({ id, requestId: id, occurrenceId: id, assetId: id === "old" ? "unit" : "new",
          performedByProviderId: "installer", completedLocalDate: "2026-03-15", completedAtMs: 1, ...audit }).run();
      }
      tx.insert(serviceBooking).values({ id: "appointment", occurrenceId: "new", providerId: "desk", requestedAtMs: 1,
        status: "confirmed", ...audit }).run();
      tx.update(maintenanceOccurrence).set({ serviceBookingId: "appointment" }).where(eq(maintenanceOccurrence.id, "new")).run();
    });
    const target = { type: "completion", id: "old" } as const;
    const booking = { type: "booking", id: "appointment" } as const;
    const work = serviceRecordTargets(db, target);
    const visit = serviceRecordTargets(db, booking);
    expect(work.completions).toMatchObject([{ detail: expect.stringContaining("First") }]);
    expect(work.equipment.map(e => e.id)).toEqual(["unit"]);
    expect(work.bookings).toEqual([]);
    expect(work.expectedVisit?.providerId).toBe("installer");
    expect(visit.expectedVisit?.providerId).toBe("desk");
    const invoice = { kind: "invoice" as const, expectedVisit: work.expectedVisit, attachmentId: null,
      providerId: "issuer", assetId: "unit", bookingId: null, completionId: "old" };
    const quote = { ...invoice, providerId: null, assetId: "new", completionId: null, bookingId: "appointment", expectedVisit: visit.expectedVisit };
    expect(() => writeTx(db, tx => saveServiceDocument(tx, actor, { ...invoice, assetId: "new" }))).toThrow();
    const paper = writeTx(db, tx => saveServiceDocument(tx, actor, invoice));
    const estimate = writeTx(db, tx => saveServiceDocument(tx, actor, quote));
    expect(visitPaperwork(db, target)).toMatchObject([{ id: paper.id }]);
    expect(visitPaperwork(db, { ...target, id: "new" })).toEqual([]);
    expect(visitPaperwork(db, booking)).toMatchObject([{ id: estimate.id }]);
    expect(providerPaperwork(db, "installer")).toMatchObject([{ id: paper.id, relation: "Performed work" }]);
    expect(providerPaperwork(db, "issuer")).toMatchObject([{ id: paper.id, relation: "Document provider" }]);
    expect(providerPaperwork(db, "desk")).toMatchObject([{ id: estimate.id, relation: "Booked visit" }]);
    writeTx(db, tx => {
      tx.update(completion).set({ voidedAtMs: 5 }).where(eq(completion.id, "old")).run();
      tx.update(serviceBooking).set({ providerId: "issuer" }).where(eq(serviceBooking.id, "appointment")).run();
    });
    for (const input of [invoice, quote]) expect(() => writeTx(db, tx => saveServiceDocument(tx, actor, input))).toThrow();
    expect(visitPaperwork(db, target)).toMatchObject([{ id: paper.id }]);
    expect(equipmentServicePaperwork(db, "unit")).toMatchObject([{ id: paper.id }]);
  });

  it("finds service paperwork by the equipment, visit, work, provider or original file", () => {
    const audit = { createdAtMs: 1, updatedAtMs: 1 };
    const ids = writeTx(handle.db, db => {
      db.insert(serviceProvider).values({ id: "crew", name: "Fixture Repairs", ...audit }).run();
      db.insert(maintenanceOccurrence).values({ id: "check", title: "Inspect the seal", source: "manual", status: "due",
        assetId: "unit", dueDate: "2026-03-15", originalDueDate: "2026-03-15", assignmentMode: "shared", ...audit }).run();
      db.insert(serviceBooking).values({ id: "visit", occurrenceId: "check", reference: "V%_41", requestedAtMs: 1,
        providerId: "crew", status: "confirmed", ...audit }).run();
      db.insert(completion).values({ id: "done", requestId: "req", occurrenceId: "check", performedByProviderId: "crew",
        completedLocalDate: "2026-03-15", completedAtMs: 1, ...audit }).run();
      const links = { attachmentId: null, assetId: null, providerId: null, bookingId: null, completionId: null };
      const visit = saveServiceDocument(db, actor, { ...links, bookingId: "visit", attachmentId: "manual", kind: "invoice" });
      const work = saveServiceDocument(db, actor, { ...links, completionId: "done", kind: "receipt", documentNo: "R-003" });
      const unit = saveServiceDocument(db, actor, { ...links, assetId: "unit", providerId: "crew", kind: "report" });
      return { visit: visit.id, work: work.id, unit: unit.id };
    });
    const library = (query: string) => readDocumentLibrary(handle.db, { query, manualsOnly: false, serviceOnly: true, page: 1 }).rows;
    const cases: [string, string[]][] = [
      ["Synthetic equipment", [ids.visit, ids.work, ids.unit]], ["Fixture Repairs", [ids.visit, ids.work, ids.unit]],
      ["Inspect the seal", [ids.visit, ids.work]], ["V%_41", [ids.visit]], ["Vxx41", []], ["Manual.pdf", [ids.visit]],
    ];
    for (const [query, expected] of cases) {
      expect(library(query).map(row => row.id).sort()).toEqual(expected.toSorted());
      const globalIds = searchRecords(handle.db, query, { kind: "documents" }).flatMap(group => group.hits.map(hit => hit.id));
      expect(globalIds.filter(id => id !== "manual").sort()).toEqual(expected.toSorted());
    }
    expect(library("V%_41")[0]).toMatchObject({ name: "Invoice · Synthetic equipment", info: expect.stringContaining("V%_41") });
    expect(library("R-003")[0]).toMatchObject({ name: "R-003", info: expect.stringContaining("Inspect the seal") });
    expect(library("Old title")).toHaveLength(1);
    expect(library("")).toHaveLength(3);
    expect(equipmentServicePaperwork(handle.db, "unit").map(row => row.id).sort()).toEqual(Object.values(ids).sort());
    expect(equipmentServicePaperwork(handle.db, "other")).toEqual([]);
  });

  it("preserves current cached text and keeps manual pagination in bounds", () => {
    writeTx(handle.db, (db) => {
      db.update(attachment).set({ kind: "manual" }).where(eq(attachment.id, "manual")).run();
      db.insert(documentText).values({
        attachmentId: "manual", sha256: "abc", extractorVersion: EXTRACTOR_VERSION,
        status: "truncated", pagesJson: JSON.stringify([
          { page: 1, text: "Cover" },
          { page: 2, text: 'Fridge\r\n  \tdefrost\u00a0procedure. Read "50%_load".' },
          { page: 3, text: "Fridge defrost procedure continued." },
        ]), updatedAtMs: 2,
      }).run();
      db.insert(attachment).values(Array.from({ length: 41 }, (_, idx) => ({
        id: `library-page-${idx}`, kind: "manual" as const, mime: "application/pdf",
        sha256: `library-page-${idx}`, byteSize: 1, storagePath: `test/page-${idx}.pdf`,
        originalFilename: `Guide ${idx}.pdf`, createdAtMs: idx + 2, updatedAtMs: idx + 2,
      }))).run();
    });
    const library = (query: string, page = 1) => readDocumentLibrary(handle.db, { query, manualsOnly: true, page });
    expect(library("Guide")).toMatchObject({ total: 41, page: 1, lastPage: 2 });
    expect(library("Guide").rows).toHaveLength(40);
    expect(library("Guide", 200)).toMatchObject({
      total: 41, page: 2, lastPage: 2, rows: [{ id: "library-page-0" }],
    });
    for (const phrase of ["Fridge defrost", "fridge   defrost\tprocedure", '"50%_load"']) {
      expect(library(phrase).rows).toMatchObject([{ id: "manual", matchPage: 2 }]);
      expect(searchRecords(handle.db, phrase, { kind: "documents" })).toMatchObject([
        { hits: [{ id: "manual", href: `/documents/manual?${new URLSearchParams({ page: "2", find: phrase })}`, secondary: "PDF · Page 2" }] },
      ]);
    }
    for (const absent of ['"page"', "50%Xload", "Cover Fridge", "defrost Fridge", "Fridge procedure"]) {
      expect(library(absent).rows).toHaveLength(0);
      expect(searchRecords(handle.db, absent, { kind: "documents" })).toEqual([]);
    }
    writeTx(handle.db, (db) => db.update(documentText).set({ extractorVersion: "obsolete" })
      .where(eq(documentText.attachmentId, "manual")).run());
    expect(library("Fridge defrost").rows).toHaveLength(0);
    expect(searchRecords(handle.db, "Fridge defrost", { kind: "documents" })).toHaveLength(0);
  });
});
