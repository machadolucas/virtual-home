import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { POST } from "@/app/api/upload/route";
import { createEquipmentDraft } from "@/server/actions/assets/equipment";
import { attachmentPath } from "@/server/files/store";
import { asset, attachment, attachmentLink, auditLog, idempotencyKey, user } from "@/db/schema";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { seedUser, testDb } from "../../helpers/db";
import { syntheticPdf } from "../../helpers/pdf";

const session = vi.hoisted(() => ({ userId: "", invalidate: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: session.invalidate }));
vi.mock("@/server/auth/session", () => ({
  requireFreshSession: async () => { throw new Error("Unexpected destructive operation during upload"); },
  requireSession: async () => ({ user: { id: session.userId } }), UnauthorizedError: class extends Error {},
}));

let handle: DbHandle;
beforeEach(() => {
  session.invalidate.mockReset();
  handle = testDb(); setDbForTests(handle);
  session.userId = seedUser(handle, { username: "reader", name: "Reader" }).id;
});
afterEach(() => { setDbForTests(null); handle.close(); });
const details = () => ({ name: "Pressure gauge", category: "other", status: "planned", manufacturer: "Fixture Works",
  modelName: "A-10", notes: "Behind the blue panel", requestId: "fixture-new-equipment", expectedAccountId: session.userId });

function post(fileRole = "manual", changed: Record<string, unknown> = {}, text = "Gauge instructions") {
  const body = new FormData();
  body.set("file", new Blob([new Uint8Array(syntheticPdf([text]))], { type: "application/pdf" }), "Guide.pdf");
  body.set("newEquipment", JSON.stringify({ ...details(), fileRole, ...changed }));
  return POST(new Request("http://fixture.test/api/upload", { method: "POST", headers: { "x-vh-equipment-account": session.userId }, body }), undefined);
}

it("recovers the committed unit and link after invalidation fails and permits deliberate filing of the same bytes on another unit", async () => {
  session.invalidate.mockImplementationOnce(() => { throw new Error("Synthetic interrupted response"); });
  expect((await post()).status).toBe(500);
  const first = handle.db.select().from(asset).get()!;
  const link = handle.db.select().from(attachmentLink).get()!;
  expect(first).toMatchObject({ name: "Pressure gauge", category: "other", modelName: "A-10", status: "planned", notes: "Behind the blue panel", createdBy: session.userId });
  expect(link).toMatchObject({ entityId: first.id, role: "manual" });
  expect(await (await post()).json()).toEqual({ assetId: first.id, linkId: link.id });
  for (const change of [{ manufacturer: "Other factory" }, { systemIds: ["different"] }]) {
    expect((await post("manual", change)).status).toBe(409);
  }
  expect((await post("manual", {}, "Other bytes")).status).toBe(409);
  expect(await createEquipmentDraft(details())).toMatchObject({ ok: false, error: "equipment_draft_changed" });
  expect(handle.db.select().from(asset).all()).toHaveLength(1);
  expect(handle.db.select().from(attachment).all()).toHaveLength(1);
  expect(handle.db.select().from(auditLog).where(eq(auditLog.entityTable, "asset")).all()).toHaveLength(1);
  const another = await post("manual", { requestId: "separate-equipment", name: "Second gauge" });
  expect(another.ok).toBe(true);
  expect((await another.json()).assetId).not.toBe(first.id);
  expect(handle.db.select().from(attachment).all()).toHaveLength(1);
  expect(handle.db.select().from(attachmentLink).all()).toHaveLength(2);
  const original = handle.db.select().from(attachment).get()!;
  expect(await readFile(attachmentPath(original, "orig")!)).toEqual(syntheticPdf(["Gauge instructions"]));
});

it("leaves neither a visible file nor a unit when the account, file type or room is wrong", async () => {
  expect((await post("manual", { expectedAccountId: "another-reader" })).status).toBe(403);
  expect((await post("nameplate")).status).toBe(415);
  expect((await post("manual", { locationId: "removed-room" })).status).toBe(422);
  expect(handle.db.select().from(asset).all()).toEqual([]);
  expect(handle.db.select().from(attachment).all()).toEqual([]);
  expect(handle.db.select().from(attachmentLink).all()).toEqual([]);
  expect(handle.db.select().from(idempotencyKey).all()).toEqual([]);
  expect((await post()).ok).toBe(true);
});

it("confirms a name-only equipment save under its original account and request", async () => {
  const input = details();
  session.invalidate.mockImplementationOnce(() => { throw new Error("Synthetic interrupted response"); });
  expect(await createEquipmentDraft(input)).toMatchObject({ ok: false, error: "internal" });
  const first = handle.db.select().from(asset).get()!;
  session.userId = seedUser(handle, { username: "second", name: "Second reader" }).id;
  expect(await createEquipmentDraft(input)).toMatchObject({ ok: false, error: "equipment_account_changed" });
  session.userId = input.expectedAccountId;
  expect(await createEquipmentDraft({ ...input, status: "installed" })).toMatchObject({ ok: false, error: "equipment_draft_changed" });
  expect(await createEquipmentDraft(input)).toEqual({ ok: true, data: { assetId: first.id, linkId: null } });
  expect(handle.db.select().from(asset).all()).toHaveLength(1);
});

it("returns the same creation receipt to simultaneous submissions of identical bytes", async () => {
  const [a, b] = await Promise.all([post(), post()]);
  expect(a.ok).toBe(true);
  expect(b.ok).toBe(true);
  expect(await a.json()).toEqual(await b.json());
  expect(handle.db.select().from(asset).all()).toHaveLength(1);
  expect(handle.db.select().from(attachment).all()).toHaveLength(1);
  expect(handle.db.select().from(attachmentLink).all()).toHaveLength(1);
});

it("rechecks membership before publishing the equipment and its attachment", async () => {
  // The transport fixture still supplies the identity established when the request began.
  writeTx(handle.db, tx => tx.update(user).set({ banned: true }).where(eq(user.id, session.userId)).run());
  expect((await post()).status).toBe(401);
  expect(handle.db.select().from(asset).all()).toHaveLength(0);
  expect(handle.db.select().from(attachment).all()).toHaveLength(0);
  expect(handle.db.select().from(attachmentLink).all()).toHaveLength(0);
  expect(handle.db.select().from(idempotencyKey).all()).toHaveLength(0);
});

it("protects a picked document batch across account changes and reuses the saved title on a manual retry", async () => {
  const accountId = session.userId;
  const upload = () => {
    const body = new FormData();
    body.set("file", new Blob([new Uint8Array(syntheticPdf(["Shared library instructions"]))], { type: "application/pdf" }), "Instructions.pdf");
    body.set("kind", "manual");
    return POST(new Request("http://fixture.test/api/upload", { method: "POST", headers: { "x-vh-document-account": accountId }, body }), undefined);
  };
  session.userId = seedUser(handle, { username: "other-reader", name: "Other reader" }).id;
  expect((await upload()).status).toBe(403);
  expect(handle.db.select().from(attachment).all()).toHaveLength(0);
  session.userId = accountId;
  const first = await upload();
  expect(first.status).toBe(201);
  const { id } = await first.json();
  writeTx(handle.db, tx => tx.update(attachment).set({ caption: "Saved guide" }).where(eq(attachment.id, id)).run());
  expect(await (await upload()).json()).toMatchObject({ id, title: "Saved guide", kind: "manual", deduped: true });
  expect(handle.db.select().from(attachment).all()).toHaveLength(1);
});
