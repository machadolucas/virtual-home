import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { writeTx } from "@/db/client";
import { asset, attachment, attachmentLink, serviceDocument } from "@/db/schema";
import { readDocumentLibrary, referenceFilePage } from "@/server/queries/documents";
import { testDb } from "../../helpers/db";

it("pages only eligible, unfiled files and recognizes a manual already filed on another unit", () => {
  const handle = testDb();
  try {
    writeTx(handle.db, tx => {
      for (const id of ["unit", "other-unit"])
        tx.insert(asset).values({ id, name: id, category: "appliance", status: "installed", createdAtMs: 1, updatedAtMs: 1 }).run();
      const documents = Array.from({ length: 41 }, (_, i) => ({
        id: `file-${i}`, kind: "pdf" as const, originalFilename: `Fixture guide ${i}.pdf`,
        mime: "application/pdf", sha256: `fixture-${i}`, storagePath: `fixture/${i}.pdf`,
        byteSize: 1, createdAtMs: i + 1, updatedAtMs: i + 1,
      }));
      tx.insert(attachment).values(documents).run();
      tx.insert(attachment).values({ ...documents[0]!, id: "audio", mime: "audio/mpeg", kind: "other",
        sha256: "fixture-audio", originalFilename: "Fixture recording", createdAtMs: 100 }).run();
      tx.insert(attachmentLink).values([
        { id: "already-filed", attachmentId: "file-40", entityKind: "asset", entityId: "unit", role: "document" },
        { id: "close-up-only", attachmentId: "file-39", entityKind: "asset", entityId: "unit", role: "close_up" },
        { id: "other-manual", attachmentId: "file-39", entityKind: "asset", entityId: "other-unit", role: "manual" },
      ]).run();
      tx.insert(serviceDocument).values({ id: "invoice", kind: "invoice", documentNo: "Fixture guide invoice",
        assetId: "unit", createdAtMs: 200, updatedAtMs: 200 }).run();
    });
    const result = readDocumentLibrary(handle.db, { filesForEquipmentId: "unit", manualsOnly: false, query: "Fixture", page: 1 });
    expect(result).toMatchObject({ total: 40, lastPage: 1 });
    expect(result.rows).toHaveLength(40);
    expect(result.rows[0]).toMatchObject({ id: "file-39", manual: true });
    expect(result.rows.at(-1)?.id).toBe("file-0");
    expect(result.rows.every(row => row.file)).toBe(true);
    const saved = referenceFilePage(handle.db, "Fixture guide", 1);
    expect(saved.lastPage).toBe(2);
    expect(saved.files).toHaveLength(40);
    expect(saved.files[0]).toMatchObject({ id: "file-40", equipmentId: "unit" });
    expect(saved.files[1]).toMatchObject({ id: "file-39", equipmentId: "other-unit" });
    expect(saved.files[2]?.equipmentId).toBeNull();
    writeTx(handle.db, tx => {
      tx.insert(attachmentLink).values({ id: "shared-paperwork", attachmentId: "file-40",
        entityKind: "asset", entityId: "other-unit", role: "manual" }).run();
    });
    expect(referenceFilePage(handle.db, "Fixture guide", 1).files[0]?.equipmentId).toBeNull();
    expect(referenceFilePage(handle.db, "Fixture guide", 2).files.map(file => file.id)).toEqual(["file-0"]);
    expect(referenceFilePage(handle.db, "unit", 1).files.map(file => file.id)).toEqual(["file-40", "file-39"]);
  } finally { handle.close(); }
});
