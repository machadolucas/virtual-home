import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, attachment, attachmentLink } from "@/db/schema";
import { equipmentWithManual } from "@/server/queries/maintenance/homeConnections";
import { seedAsset, setupHarness, teardownHarness } from "./harness";

vi.mock("server-only", () => ({}));

it("only offers an installed physical unit with its own manual link", async () => {
  const h = await setupHarness();
  try {
    const { db } = h.handle;
    expect(equipmentWithManual(db)).toBeNull();
    const id = seedAsset(h.handle, "Air handler");
    const peer = seedAsset(h.handle, "Air handler");
    const file = newId();
    writeTx(db, tx => {
      tx.insert(attachment).values({
        id: file, kind: "manual", mime: "application/pdf", byteSize: 1, sha256: "f".repeat(64),
        storagePath: "manual.pdf", originalFilename: "manual.pdf", createdAtMs: 1, updatedAtMs: 1,
      }).run();
      tx.insert(attachmentLink).values([
        { id: newId(), attachmentId: file, entityId: id, entityKind: "asset", role: "receipt" },
        { id: newId(), attachmentId: file, entityId: peer, entityKind: "part", role: "manual" },
      ]).run();
    });
    expect(equipmentWithManual(db)).toBeNull();
    writeTx(db, tx => {
      tx.insert(attachmentLink).values({
        id: newId(), attachmentId: file, entityId: id, entityKind: "asset", role: "manual",
      }).run();
    });
    expect(equipmentWithManual(db)).toEqual({ id, name: "Air handler" });
    for (const change of [{ isVirtual: true }, { isVirtual: false, status: "retired" as const }]) {
      writeTx(db, tx => { tx.update(asset).set(change).where(eq(asset.id, id)).run(); });
      expect(equipmentWithManual(db)).toBeNull();
    }
  } finally { teardownHarness(h); }
});
