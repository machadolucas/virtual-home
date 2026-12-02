import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { asset, attachment, attachmentLink, auditLog, documentText } from "@/db/schema";
import { changeHouseFiling, fileHouseUpload, updateDocumentMetadata } from "@/server/documents/service";
import { EXTRACTOR_VERSION } from "@/server/documents/text";
import { readDocumentLibrary } from "@/server/queries/documents";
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
    const classified = writeTx(db, tx => changeHouseFiling(tx, user, { id: "drawing", expectedType: "general", type: "electrical" }));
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
    expect(searchRecords(db, "isolation valve", { kind: "documents" })[0]?.hits[0]?.href).toBe("/documents/drawing?page=2");
    writeTx(db, tx => changeHouseFiling(tx, user, { id: "drawing", expectedType: "electrical", type: null }));
    expect(house().total).toBe(0);
    expect(readDocumentLibrary(db, { query: "Boiler", manualsOnly: true, page: 1 }).rows.map(row => row.id)).toEqual(["drawing"]);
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
