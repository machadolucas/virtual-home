import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { asset, auditLog, idempotencyKey, SERVICE_RECORD_RECEIPT_PREFIX, serviceDocument } from "@/db/schema";
import { action, type ActionResult } from "@/server/api/action";
import { editServiceDocument } from "@/server/actions/documents";
import { IDEMPOTENCY_RETENTION_MS, runHousekeeping } from "@/worker/jobs/housekeeping";
import { seedUser, testDb } from "../../helpers/db";
import { fakeClock } from "../../helpers/clock";

const mocks = vi.hoisted(() => ({ userId: "", revalidate: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => ({ user: { id: mocks.userId } }),
  requireFreshSession: async () => ({ user: { id: mocks.userId } }),
  UnauthorizedError: class extends Error {},
}));

let handle: DbHandle;
beforeEach(() => {
  mocks.revalidate.mockReset();
  handle = testDb();
  setDbForTests(handle);
  mocks.userId = seedUser(handle, { name: "Fixture reader", username: "reader" }).id;
  writeTx(handle.db, db => db.insert(asset).values({
    id: "unit", name: "Fixture lamp", category: "appliance", status: "planned", createdAtMs: 1, updatedAtMs: 1,
  }).run());
});
afterEach(() => { setDbForTests(null); handle.close(); });
const invoice = { kind: "invoice", assetId: "unit", bookingId: null, completionId: null, providerId: null, attachmentId: null, amountCents: 2745 };
function success<T>(result: ActionResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

it.each(["requestId", "idempotencyKey"])("confirms the original creation and edit after invalidation fails (%s)", async key => {
  const request = { ...invoice, [key]: "create-fixture-invoice" };
  const interrupt = () => mocks.revalidate.mockImplementationOnce(() => { throw new Error("Fixture cache interruption"); });
  interrupt();
  expect(await editServiceDocument(request)).toMatchObject({ ok: false, error: "internal" });
  const [created] = handle.db.select().from(serviceDocument).all();
  expect(created).toBeDefined();
  const first = { id: created!.id, updatedAtMs: created!.updatedAtMs };

  const update = { ...invoice, id: first.id, expectedUpdatedAtMs: first.updatedAtMs, notes: "Checked", [key]: "edit-fixture-invoice" };
  interrupt();
  expect(await editServiceDocument(update)).toMatchObject({ ok: false, error: "internal" });
  const edited = handle.db.select().from(serviceDocument).get()!;
  const second = { id: edited.id, updatedAtMs: edited.updatedAtMs };
  expect(second.updatedAtMs).toBeGreaterThan(first.updatedAtMs);
  const latest = success(await editServiceDocument({ ...update, expectedUpdatedAtMs: second.updatedAtMs, notes: "Paid", [key]: "mark-fixture-paid" }));

  runHousekeeping({ handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
  expect(success(await editServiceDocument(request))).toEqual(first);
  expect(success(await editServiceDocument(update))).toEqual(second);
  expect(handle.db.select().from(serviceDocument).all()).toMatchObject([{ ...latest, notes: "Paid" }]);
  expect(handle.db.select().from(auditLog).all().filter(row => row.entityTable === "service_document")).toHaveLength(3);
  expect(await editServiceDocument({ ...update, [key]: "different-edit-key" })).toMatchObject({ ok: false, error: "document_changed" });
});

it("binds the request to its member, operation and original values", async () => {
  const requestId = "shared-fixture-request";
  const generic = action(z.object({ idempotencyKey: z.string() }), () => "another operation");
  success(await generic({ idempotencyKey: requestId }));
  const first = success(await editServiceDocument({ ...invoice, requestId }));
  expect(await editServiceDocument({ ...invoice, requestId, amountCents: 999 })).toMatchObject({ ok: false, error: "service_record_request_conflict" });
  expect(await editServiceDocument({ ...invoice, requestId, id: first.id, expectedUpdatedAtMs: first.updatedAtMs })).toMatchObject({
    ok: false, error: "service_record_request_conflict",
  });
  const row = handle.db.select().from(idempotencyKey).all().find(entry => entry.key.startsWith(SERVICE_RECORD_RECEIPT_PREFIX))!;
  expect(await generic({ idempotencyKey: row.key })).toMatchObject({ ok: false, error: "invalid_request" });
  mocks.userId = seedUser(handle, { name: "Second reader", username: "second" }).id;
  expect(success(await editServiceDocument({ ...invoice, requestId })).id).not.toBe(first.id);
  expect(handle.db.select().from(serviceDocument).all()).toHaveLength(2);
});

it("rolls back the invoice and its audit when storing its receipt fails", async () => {
  handle.sqlite.exec(`CREATE TRIGGER fixture_receipt_failure BEFORE INSERT ON idempotency_key
    BEGIN SELECT RAISE(FAIL, 'fixture receipt failure'); END`);
  const request = { ...invoice, requestId: "recover-fixture" };
  expect(await editServiceDocument(request)).toMatchObject({ ok: false, error: "internal" });
  expect(handle.db.select().from(serviceDocument).all()).toHaveLength(0);
  expect(handle.db.select().from(auditLog).all().filter(row => row.entityTable === "service_document")).toHaveLength(0);
  handle.sqlite.exec("DROP TRIGGER fixture_receipt_failure");
  success(await editServiceDocument(request));
  expect(handle.db.select().from(serviceDocument).all()).toHaveLength(1);
});
