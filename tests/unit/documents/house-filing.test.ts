import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { asset, attachment, attachmentLink, auditLog, documentText } from "@/db/schema";
import { changeHouseFiling, fileHouseUpload, updateDocumentMetadata } from "@/server/documents/service";
import { EXTRACTOR_VERSION } from "@/server/documents/text";
import { readDocumentLibrary } from "@/server/queries/documents";
import { libraryHref, readDrawingType } from "@/features/documents/libraryCategory";
import { searchRecords } from "@/server/queries/search";
import { seedUser, testDb } from "../../helpers/db";

it("files one existing manual independently, searches its type and PDF pages, and protects another member’s changes", () => {
  const handle = testDb();
  const { db } = handle;
  try {
    const user = seedUser(handle, { username: "reader", name: "Reader" }).id;
    writeTx(db, tx => {
      tx.insert(attachment).values([
        { id: "drawing", originalFilename: "SCAN001.pdf", caption: "East wing", kind: "manual", mime: "application/pdf", sha256: "abc", storagePath: "a.pdf", byteSize: 1, createdAtMs: 1, updatedAtMs: 1 },
        { id: "photo", originalFilename: "SCAN002.jpg", kind: "photo", mime: "image/jpeg", sha256: "def", storagePath: "b.jpg", byteSize: 1, createdAtMs: 2, updatedAtMs: 2 },
      ]).run();
      tx.insert(asset).values({ id: "boiler", name: "Boiler", category: "other", status: "installed", createdAtMs: 1, updatedAtMs: 1 }).run();
      tx.insert(attachmentLink).values({ id: "link", attachmentId: "drawing", entityKind: "asset", entityId: "boiler", role: "manual" }).run();
      tx.insert(documentText).values({ attachmentId: "drawing", sha256: "abc", extractorVersion: EXTRACTOR_VERSION, status: "ready", pagesJson: JSON.stringify([{ page: 2, text: "Boiler isolation valve" }]), updatedAtMs: 1 }).run();
    });
    const house = (query = "") => readDocumentLibrary(db, { query, manualsOnly: false, houseOnly: true, page: 1 });
    const upload = () => writeTx(db, tx => fileHouseUpload(tx, user, "drawing"));
    expect(house().rows).toHaveLength(0);
    expect(upload().houseDocumentType).toBe("general");
    expect(writeTx(db, tx => fileHouseUpload(tx, user, "drawing", "plumbing")).houseDocumentType).toBe("general");
    const classified = writeTx(db, tx => changeHouseFiling(tx, user, { id: "drawing", expectedType: "general", type: "electrical" }));
    expect(writeTx(db, tx => fileHouseUpload(tx, user, "drawing", "floor_plan")).updatedAtMs).toBe(classified.updatedAtMs);
    expect(upload()).toMatchObject({ houseDocumentType: "electrical", kind: "manual", caption: "East wing", originalFilename: "SCAN001.pdf", updatedAtMs: classified.updatedAtMs });
    expect(() => writeTx(db, tx => changeHouseFiling(tx, user, { id: "drawing", expectedType: "general", type: null }))).toThrow();
    // A replay of the successful change is a no-op, including its audit entry and timestamp.
    expect(writeTx(db, tx => changeHouseFiling(tx, user, { id: "drawing", expectedType: "general", type: "electrical" })).updatedAtMs).toBe(classified.updatedAtMs);
    expect(db.select().from(auditLog).where(eq(auditLog.entityId, "drawing")).all()).toHaveLength(2);
    for (const q of ["SCAN001", "wiring diagrams", "east electrical", "electrical wing"]) {
      expect(house(q).rows.map(row => row.id)).toEqual(["drawing"]);
      expect(searchRecords(db, q, { kind: "documents" }).flatMap(group => group.hits)).toMatchObject([
        { id: "drawing", href: "/documents/drawing", secondary: "PDF · Electrical diagram" },
      ]);
    }
    expect(house("isolation valve").rows[0]).toMatchObject({ id: "drawing", manual: true, matchPage: 2 });
    const filter = { query: "isolation valve", manualsOnly: false, houseOnly: true, drawing: "electrical", page: 1 } as const;
    expect(readDocumentLibrary(db, filter)).toMatchObject({ total: 1, rows: [{ id: "drawing", matchPage: 2 }] });
    expect(readDocumentLibrary(db, { ...filter, drawing: "plumbing" }).total).toBe(0);
    expect(readDocumentLibrary(db, { ...filter, houseOnly: false, manualsOnly: true, drawing: "plumbing" }).total).toBe(1);
    expect(searchRecords(db, "isolation valve", { kind: "documents" })[0]?.hits[0]?.href).toBe("/documents/drawing?page=2&find=isolation+valve");
    writeTx(db, tx => changeHouseFiling(tx, user, { id: "drawing", expectedType: "electrical", type: null }));
    expect(house().total).toBe(0);
    expect(writeTx(db, tx => fileHouseUpload(tx, user, "drawing", "plumbing"))).toMatchObject({
      houseDocumentType: "plumbing", kind: "manual", caption: "East wing", originalFilename: "SCAN001.pdf",
    });
    expect(readDocumentLibrary(db, { query: "Boiler", manualsOnly: true, page: 1 }).rows.map(row => row.id)).toEqual(["drawing"]);
  } finally { handle.close(); }
});

it("paginates within the chosen type and carries it only on House library links", () => {
  const handle = testDb();
  try {
    const files = Array.from({ length: 42 }, (_, i) => ({
      id: `file-${i}`, originalFilename: `Fixture drawing ${i}.pdf`, kind: "pdf" as const, mime: "application/pdf",
      sha256: `hash-${i}`, storagePath: `drawings/${i}.pdf`, byteSize: 1, createdAtMs: i + 1, updatedAtMs: i + 1,
      houseDocumentType: i === 41 ? "plumbing" as const : "electrical" as const,
    }));
    writeTx(handle.db, tx => tx.insert(attachment).values(files).run());
    const filter = { query: "fixture", manualsOnly: false, houseOnly: true, drawing: "electrical" } as const;
    const first = readDocumentLibrary(handle.db, { ...filter, page: 1 });
    expect(first).toMatchObject({ total: 41, page: 1, lastPage: 2 });
    expect(first.rows).toHaveLength(40);
    expect(first.rows[0]?.id).toBe("file-40");
    const second = readDocumentLibrary(handle.db, { ...filter, page: 2 });
    expect(second.rows.map(row => row.id)).toEqual(["file-0"]);
    expect(libraryHref("fixture", "house", second.page, filter.drawing)).toBe("/documents?q=fixture&category=house&drawing=electrical&page=2");
    expect(libraryHref("fixture", "manuals", 1, filter.drawing)).toBe("/documents?q=fixture&category=manuals");
    expect(readDrawingType(["electrical", "plumbing"])).toBeUndefined();
    expect(readDrawingType("old")).toBeUndefined();
  } finally { handle.close(); }
});

it("saves only edited metadata across filing or renames, and preserves timestamp checks for older callers", () => {
  const handle = testDb();
  const { db } = handle;
  try {
    const user = seedUser(handle, { username: "editor", name: "Editor" }).id;
    const initial = { caption: null, originalFilename: "scan.pdf" };
    const opened = { id: "scan", expectedUpdatedAtMs: 1, expectedMetadata: initial };
    writeTx(db, tx => tx.insert(attachment).values({
      id: opened.id, ...initial, kind: "pdf", mime: "application/pdf", sha256: "abc", storagePath: "a.pdf", byteSize: 1, createdAtMs: 1, updatedAtMs: 1,
    }).run());
    writeTx(db, tx => fileHouseUpload(tx, user, opened.id));
    expect(() => writeTx(db, tx => updateDocumentMetadata(tx, user, { id: opened.id, expectedUpdatedAtMs: 1, caption: "Legacy" }))).toThrow();
    writeTx(db, tx => updateDocumentMetadata(tx, user, { ...opened, originalFilename: "electrical.pdf" }));
    const saveTitle = (caption: string) => writeTx(db, tx => updateDocumentMetadata(tx, user, { ...opened, caption }));
    const saved = saveTitle("Fuse panel");
    expect(saveTitle("Fuse panel")).toEqual(saved);
    expect(() => saveTitle("Basement wiring")).toThrow();
    const row = db.select().from(attachment).where(eq(attachment.id, opened.id)).get();
    expect(row).toMatchObject({ caption: "Fuse panel", originalFilename: "electrical.pdf", houseDocumentType: "general" });
    writeTx(db, tx => updateDocumentMetadata(tx, user, {
      ...opened, expectedMetadata: { caption: "Fuse panel", originalFilename: "electrical.pdf" }, caption: "Basement wiring",
    }));
    expect(db.select().from(attachment).where(eq(attachment.id, opened.id)).get()?.caption).toBe("Basement wiring");
  } finally { handle.close(); }
});
