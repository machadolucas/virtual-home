import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { asset, attachment, attachmentLink, documentText, maintenancePlan } from "@/db/schema";
import { readManualMaintenance } from "@/server/actions/documents";
import { equipmentCare } from "@/server/documents/equipmentCare";
import { readManualIndex } from "@/server/documents/manualIndex";
import { documentTextStatus, EXTRACTOR_VERSION } from "@/server/documents/text";
import { seedUser, testDb } from "../../helpers/db";

const session = vi.hoisted(() => ({ id: "" }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => ({ user: { id: session.id } }),
  requireFreshSession: async () => ({ user: { id: session.id } }),
  UnauthorizedError: class extends Error {},
}));

let handle: DbHandle;
beforeEach(() => {
  handle = testDb();
  setDbForTests(handle);
  session.id = seedUser(handle, { name: "Reader", username: "reader" }).id;
  writeTx(handle.db, tx => tx.insert(attachment).values({
    id: "guide", kind: "manual", mime: "application/pdf", sha256: "fixture", originalFilename: "Guide.pdf",
    storagePath: "guide.pdf", byteSize: 10, createdAtMs: 1, updatedAtMs: 1,
  }).run());
});
afterEach(() => { setDbForTests(null); handle.close(); });

function index(pages: string[], status: "ready" | "truncated" = "ready") {
  writeTx(handle.db, tx => tx.insert(documentText).values({
    attachmentId: "guide", sha256: "fixture", extractorVersion: EXTRACTOR_VERSION, status,
    pagesJson: JSON.stringify(pages.map((text, i) => ({ page: i + 1, text }))), updatedAtMs: 1,
  }).run());
}

it("reads only suggestions, grouped by source, with no schedule or full page text", async () => {
  index(["Confidential cover", "Clean the filter every three weeks.", "Clean the filter every three weeks.",
    "Check the seal every month.", "Check the seal every year.", "Suositellaan suodatinten vaihtamista 2 – 4 kk välein."]);
  const input = { fileId: "guide", expectedAccountId: session.id };
  const reply = await readManualMaintenance(input);
  expect(reply).toMatchObject({ ok: true, data: { status: "ready", suggestions: [
    { pages: [2, 3], reminder: { text: "Clean the filter", interval: { every: 3, unit: "week" } } },
    { pages: [4], conflictingPage: 5, reminder: { text: "Check the seal" } },
    { pages: [6], reminder: { choices: [{ every: 2 }, { every: 3 }, { every: 4 }] } },
  ] } });
  expect(JSON.stringify(reply)).not.toContain("Confidential cover");
  expect(handle.db.select().from(maintenancePlan).all()).toEqual([]);
  session.id = seedUser(handle, { name: "Second reader", username: "second" }).id;
  expect(await readManualMaintenance(input)).toMatchObject({ ok: false, error: "filing_account_changed" });
});

it("keeps qualification across page breaks and skips clipped or excessively long wording", () => {
  index(["Inspect the seal every month.", "Or after 300 operating hours.", "Do not",
    "clean the pump every week.", "If dusty, clean the vent every week.",
    "Wash the filter every week. " + "x".repeat(64_000), "Clean the filter every day"], "truncated");
  expect(readManualIndex(handle.db, "guide")).toEqual({ status: "truncated", suggestions: [] });
});

it("compares repeats even on the same page or beyond the page toolbar limit", () => {
  const block = ["fan", "filter", "alarm", "valve", "detector", "pump", "screen", "coil"]
    .map(name => "Check the " + name + " every week.").join(" ");
  index(["Clean the vent every month.", block + " Clean the vent every week.",
    "Inspect the seal every month. Inspect the seal every year."]);
  const result = readManualIndex(handle.db, "guide");
  expect(result).toMatchObject({ status: "ready", suggestions: expect.arrayContaining([
    expect.objectContaining({ pages: [1], conflictingPage: 2 }),
    expect.objectContaining({ pages: [3], conflictingPage: 3 }),
  ]) });
});

it("honors equipment filing, pending and stale caches, scans and extraction failures", () => {
  const db = handle.db;
  const read = () => readManualIndex(db, "guide");
  const file = db.select().from(attachment).get()!;
  expect(read()).toEqual({ status: "pending" });
  expect(documentTextStatus(db, file)).toBe("pending");
  index(["Clean the fan every month."]);
  expect(documentTextStatus(db, file)).toBe("ready");
  writeTx(db, tx => tx.update(attachment).set({ kind: "pdf" }).where(eq(attachment.id, "guide")).run());
  expect(read()).toEqual({ status: "unavailable" });
  writeTx(db, tx => tx.insert(attachmentLink).values({
    id: "link", attachmentId: "guide", entityKind: "asset", entityId: "fixture", role: "manual",
  }).run());
  expect(read()).toMatchObject({ status: "ready", suggestions: [{ pages: [1] }] });
  for (const status of ["scan", "encrypted", "failed"] as const) {
    writeTx(db, tx => tx.update(documentText).set({ status }).where(eq(documentText.attachmentId, "guide")).run());
    expect(read()).toEqual({ status });
    expect(documentTextStatus(db, file)).toBe(status);
  }
  for (const change of [{ sha256: "old" }, { sha256: "fixture", extractorVersion: "obsolete" }]) {
    writeTx(db, tx => tx.update(documentText).set({ status: "ready", ...change }).where(eq(documentText.attachmentId, "guide")).run());
    expect(read()).toEqual({ status: "pending" });
    expect(documentTextStatus(db, file)).toBe("pending");
  }
});

it("collects just this unit’s indexed manuals, combining repeated tasks and flagging conflicts across files", () => {
  const { db } = handle;
  index(["Clean the filter every three weeks.", "Check the seal every month."]);
  writeTx(db, tx => {
    tx.insert(asset).values({ id: "pump", name: "Pump", category: "other", status: "installed", createdAtMs: 1, updatedAtMs: 1 }).run();
    const guide = tx.select().from(attachment).get()!;
    tx.insert(attachment).values({ ...guide, id: "more", sha256: "more", storagePath: "more.pdf", originalFilename: "Second.pdf" }).run();
    tx.insert(documentText).values({
      attachmentId: "more", sha256: "more", extractorVersion: EXTRACTOR_VERSION, status: "ready", updatedAtMs: 1,
      pagesJson: JSON.stringify([{ page: 1, text: "Clean your filter every three weeks. Check the seal every year." }]),
    }).run();
    for (const id of ["guide", "more"]) tx.insert(attachmentLink).values({
      id, attachmentId: id, entityKind: "asset", entityId: "pump", role: "manual",
    }).run();
  });
  const result = () => equipmentCare(db, "pump");
  expect(result()).toMatchObject({ partial: false, items: [
    { conflict: false, reminder: { text: "Clean the filter" }, sources: [{ id: "guide" }, { id: "more" }] },
    { conflict: true, reminder: { text: "Check the seal" }, sources: [{ page: 2 }, { page: 1 }] },
  ] });
  expect(equipmentCare(db, "other").items).toEqual([]);
  writeTx(db, tx => tx.update(documentText).set({ pagesJson: "x".repeat(501_000) }).where(eq(documentText.attachmentId, "more")).run());
  expect(result()).toMatchObject({ partial: true, items: [{ sources: [{ id: "guide" }] }, { conflict: false }] });
  writeTx(db, tx => tx.update(documentText).set({ pagesJson: "null" }).where(eq(documentText.attachmentId, "more")).run());
  expect(readManualIndex(db, "more")).toEqual({ status: "failed" });
  expect(result().items).toHaveLength(2);
  writeTx(db, tx => tx.update(asset).set({ status: "planned" }).run());
  expect(result().items).toHaveLength(0);
  expect(db.select().from(maintenancePlan).all()).toEqual([]);
});
