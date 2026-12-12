import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { getDb, setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { asset, attachment, completion, maintenanceOccurrence, serviceBooking, serviceDocument, serviceProvider } from "@/db/schema";
import { editServiceDocument } from "@/server/actions/documents";
import { linkDocument, serviceRecordTargets } from "@/server/documents/service";
import { GET } from "@/app/api/service-record/targets/route";
import { seedUser, testDb } from "../../helpers/db";

const auth = vi.hoisted(() => ({ allowed: true }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  const requireSession = async () => {
    if (!auth.allowed) throw new UnauthorizedError();
    return { user: { id: "reader" } };
  };
  return { UnauthorizedError, requireSession, requireFreshSession: requireSession };
});

const audit = { createdAtMs: 1, updatedAtMs: 1 };
let handle: DbHandle;
const base = { kind: "invoice", assetId: "unit", attachmentId: "file", bookingId: null, completionId: null,
  providerId: null, expectedAccountId: "reader" };
beforeEach(() => {
  auth.allowed = true;
  handle = testDb();
  setDbForTests(handle);
  seedUser(handle, { id: "reader", username: "reader", name: "Reader" });
  writeTx(handle.db, tx => {
    for (const id of ["unit", "other"]) {
      tx.insert(asset).values({ id, name: "Pump", category: "other", status: "installed", ...audit }).run();
      tx.insert(maintenanceOccurrence).values({ id, title: "Check seal", source: "manual", status: "due", assetId: id,
        dueDate: "2026-03-15", originalDueDate: "2026-03-15", assignmentMode: "shared", ...audit }).run();
    }
    tx.insert(attachment).values({ id: "file", kind: "pdf", originalFilename: "Slip.pdf", sha256: "synthetic",
      storagePath: "test/slip.pdf", mime: "application/pdf", byteSize: 1, ...audit }).run();
    for (const role of ["document", "manual"]) linkDocument(tx, "reader", { attachmentId: "file", entityKind: "asset", entityId: "unit", role });
    for (const id of ["desk", "installer", "issuer"]) tx.insert(serviceProvider).values({ id, name: id, ...audit }).run();
    tx.insert(serviceBooking).values({ id: "booking", providerId: "desk", occurrenceId: "unit", requestedAtMs: 1,
      status: "confirmed", ...audit }).run();
    tx.update(maintenanceOccurrence).set({ serviceBookingId: "booking" }).where(eq(maintenanceOccurrence.id, "unit")).run();
    tx.insert(completion).values({ id: "work", requestId: "req", occurrenceId: "unit", assetId: "unit",
      performedByProviderId: "installer", completedLocalDate: "2026-03-15", completedAtMs: 1, ...audit }).run();
  });
});
afterEach(() => { setDbForTests(null); handle.close(); });
const read = (query: string) => GET(new Request("https://example.test/api/service-record/targets?" + query), {});
function picker() {
  const targets = serviceRecordTargets(getDb().db);
  return { booking: targets.bookings[0]!.visit!, completion: targets.completions[0]!.visit! };
}

it("offers only an exact single file unit and rechecks it without overriding an explicit choice", async () => {
  auth.allowed = false;
  expect((await read("file=file")).status).toBe(401);
  auth.allowed = true;
  expect((await read("file=file&file=file")).status).toBe(400);
  const response = await read("file=file");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toMatchObject({ fileEquipmentId: "unit", accountId: "reader" });
  const selected = { ...base, selection: { fileEquipmentId: "unit" }, requestId: "file-choices-1" };
  const filed = await editServiceDocument(selected);
  expect(filed.ok).toBe(true);
  writeTx(handle.db, tx => linkDocument(tx, "reader", { attachmentId: "file", entityKind: "asset", entityId: "other" }));
  expect(await (await read("file=file")).json()).toMatchObject({ fileEquipmentId: null });
  expect(await editServiceDocument(selected)).toEqual(filed);
  expect(await editServiceDocument({ ...selected, requestId: "file-choices-2" })).toMatchObject({ ok: false, error: "service_file_changed" });
  expect(await editServiceDocument({ ...base, assetId: "other" })).toMatchObject({ ok: true });
  expect(handle.db.select().from(serviceDocument).all()).toHaveLength(2);
});

it("checks each selected visit, its unit and the relationship between the two visits", async () => {
  const selection = picker();
  expect(selection.booking.providerId).toBe("desk");
  expect(selection.completion.providerId).toBe("installer");
  const input = { ...base, selection, bookingId: "booking", completionId: "work", providerId: "issuer" };
  for (const incorrect of [{ assetId: "other" }, { assetId: null }, { selection: undefined },
    { selection: { ...selection, booking: { ...selection.booking, providerId: "issuer" } } }]) {
    expect(await editServiceDocument({ ...input, ...incorrect })).toMatchObject({ ok: false, error: "service_visit_changed" });
  }
  writeTx(handle.db, tx => tx.update(completion).set({ occurrenceId: "other" }).run());
  expect(await editServiceDocument({ ...input, selection: picker() })).toMatchObject({ ok: false, error: "service_visit_changed" });
  writeTx(handle.db, tx => tx.update(completion).set({ occurrenceId: "unit" }).run());
  expect(await editServiceDocument(input)).toMatchObject({ ok: true });
  expect(handle.db.select().from(serviceDocument).all()).toMatchObject([{ providerId: "issuer", bookingId: "booking",
    completionId: "work", assetId: "unit" }]);
});

it("guards changed, cancelled and voided work but preserves history and lost-reply confirmations", async () => {
  const selection = picker();
  const input = { ...base, selection, bookingId: "booking", completionId: "work", requestId: "both-at-once" };
  const saved = await editServiceDocument(input);
  if (!saved.ok) throw new Error(saved.error);
  writeTx(handle.db, tx => tx.update(serviceBooking).set({ updatedAtMs: 2 }).run());
  expect(await editServiceDocument({ ...input, requestId: "new-filing" })).toMatchObject({ ok: false, error: "service_visit_changed" });
  const before = picker();
  writeTx(handle.db, tx => {
    tx.update(serviceBooking).set({ status: "cancelled" }).run();
    tx.update(completion).set({ voidedAtMs: 3 }).run();
  });
  expect(picker()).toEqual({ booking: null, completion: null });
  for (const links of [{ bookingId: "booking" }, { completionId: "work" }]) {
    expect(await editServiceDocument({ ...base, ...links, selection: before })).toMatchObject({ ok: false, error: "service_visit_changed" });
  }
  expect(await editServiceDocument(input)).toEqual(saved);
  expect(await editServiceDocument({ ...base, id: saved.data.id, expectedUpdatedAtMs: saved.data.updatedAtMs,
    bookingId: "booking", completionId: "work", notes: "Invoice checked" })).toMatchObject({ ok: true });
  expect(handle.db.select().from(serviceDocument).all()).toMatchObject([{ notes: "Invoice checked" }]);
});
