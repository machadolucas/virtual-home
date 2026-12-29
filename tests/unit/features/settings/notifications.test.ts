import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const auth = vi.hoisted(() => ({ allowed: true }));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  return { UnauthorizedError, requireSession: async () => { if (!auth.allowed) throw new UnauthorizedError(); return { user: { id: "first-user" } }; } };
});
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { appAlert, asset, assetHaLink, haDevice, conditionRule, haEntity, haEntityRename, location, mcpConnection, mcpRequest } from "@/db/schema";
import { makeAsset, makeDevice, makePlan, makeOccurrence, makeWorld } from "../../domain/fixtures";
import { drain, fakeHaSender, notifyCommands, tick } from "../../domain/notify-helpers";
import { completeOccurrence } from "@/domain/completion";
import { cancelPlan, loadOccurrence, postpone, skip } from "@/domain/occurrence";
import { raiseAppAlert, raiseDoneReviewAlert } from "@/domain/notify/alerts";
import { MAX_ATTEMPTS } from "@/domain/notify/outbox";
import { haNotifyCommand } from "@/db/schema/notifications";
import { eq } from "drizzle-orm";
import { storePhoneServices } from "@/server/ha/notifyDirectory";
import { writeIntegrationStatus } from "@/server/ha/status";
import { alertHref, countOpenAlerts, notificationSnapshot } from "@/server/queries/notifications";
import { readNameChanges } from "@/server/queries/ha/registry";
import { readAlerts } from "@/server/queries/settings/system";
import { GET } from "@/app/api/notifications/route";
import { seedUser, testDb } from "../../../helpers/db";
let handle: DbHandle;
const now = 1790000000000;
beforeEach(() => {
  auth.allowed = true;
  handle = testDb(); setDbForTests(handle);
  seedUser(handle, { id: "first-user", username: "first", name: "First member" });
  seedUser(handle, { id: "second-user", username: "second", name: "Second member" });
  vi.spyOn(Date, "now").mockReturnValue(now);
});
afterEach(() => { vi.restoreAllMocks(); setDbForTests(null); handle.close(); });
function alerts(number: number, options: { seen?: boolean; resolved?: boolean; prefix?: string; timestamp?: number } = {}) {
  writeTx(handle.db, tx => {
    for (let n = 0; n < number; n++) {
      const id = `${options.prefix ?? "alert"}-${String(n).padStart(4, "0")}`;
      tx.insert(appAlert).values({ id, kind: "low_stock", severity: "warning", title: id, dedupeKey: id, firstSeenAtMs: options.timestamp ?? now, lastSeenAtMs: options.timestamp ?? now, acknowledgedAtMs: options.seen ? now : null, acknowledgedBy: options.seen ? "first-user" : null, resolvedAtMs: options.resolved ? now : null }).run();
    }
  });
}
function request(options: { id: string; userId?: string; revoked?: boolean; expiredConnection?: boolean; expiredRequest?: boolean; state?: "pending" | "approved" }) {
  writeTx(handle.db, tx => {
    tx.insert(mcpConnection).values({ id: options.id, userId: options.userId ?? "first-user", name: options.id, tokenHash: options.id, tokenPrefix: options.id, scopesJson: "[]", createdAtMs: now - 1000, expiresAtMs: options.expiredConnection ? now - 1 : now + 10000, revokedAtMs: options.revoked ? now - 1 : null }).run();
    tx.insert(mcpRequest).values({ id: options.id, connectionId: options.id, operation: "test", payloadJson: "{}", summary: "Test request", state: options.state ?? "pending", createdAtMs: now - 1000, expiresAtMs: options.expiredRequest ? now - 1 : now + 10000 }).run();
  });
}
describe("notification paging and filtering", () => {
  it("keeps historical renames out of alert counts, while preserving other informational alerts and the change log", () => {
    writeTx(handle.db, tx => {
      tx.insert(haEntity).values({ registryId: "sensor", entityId: "sensor.final", domain: "sensor", firstSeenMs: now, lastSeenMs: now }).run();
      tx.insert(asset).values({ id: "fixture-unit", name: "Garage sensor", category: "other", status: "installed", createdAtMs: now, updatedAtMs: now }).run();
      tx.insert(assetHaLink).values({ id: "missing-link", assetId: "fixture-unit", linkKind: "entity", role: "status", haEntityRegistryId: "sensor", linkState: "missing", createdAtMs: now, updatedAtMs: now }).run();
      for (let n = 0; n < 28; n++) {
        tx.insert(haEntityRename).values({ id: String(n), registryId: "sensor", oldEntityId: `sensor.old_${n}`, newEntityId: `sensor.new_${n}`, detectedAtMs: now + n, source: "registry_sync" }).run();
      }
      for (const [id, kind, severity] of [["routine","ha_entity_renamed","info"],["review","integrity","info"],["missing","ha_link_missing","warning"]] as const) {
        tx.insert(appAlert).values({ id, title: id, severity, kind, entityTable: id === "missing" ? "asset_ha_link" : null, entityId: id === "missing" ? "missing-link" : null, dedupeKey: id, firstSeenAtMs: now, lastSeenAtMs: now }).run();
      }
    });
    for (const includeAcknowledged of [true, false]) {
      const result = notificationSnapshot({ includeAcknowledged });
      expect(result.alerts[0]?.href).toBe("/equipment/fixture-unit?tab=connections&link=missing-link");
      expect(result.alerts.map(alert => alert.id)).toEqual(["missing","review"]);
      expect([result.total, result.unseen, countOpenAlerts(handle.db)]).toEqual([2, 2, 2]);
    }
    expect(readAlerts(handle.db).map(alert => alert.id)).toEqual(["missing","review"]);
    expect(readNameChanges(handle.db, 1).changes[0]?.current).toBe("sensor.new_27");
    expect(readNameChanges(handle.db, 9)).toMatchObject({ page: 2, pages: 2, total: 28, changes: [{id:"2"}, {id:"1"}, {id:"0"}] });
  });
  it("follows a renamed unit in every open view without changing the original warning or its seen state", () => {
    const original = "Home Assistant link missing for Old pump";
    writeTx(handle.db, tx => {
      tx.insert(haDevice).values({ deviceId: "pump", firstSeenMs: now, lastSeenMs: now, removedAtMs: now }).run();
      tx.insert(asset).values({ id: "unit", name: "Old pump", category: "other", status: "installed", createdAtMs: now, updatedAtMs: now }).run();
      tx.insert(assetHaLink).values({ id: "link", assetId: "unit", linkKind: "device", role: "status",
        haDeviceId: "pump", linkState: "missing", createdAtMs: now, updatedAtMs: now }).run();
      tx.insert(appAlert).values({ id: "alert", title: original, kind: "ha_link_missing", severity: "warning",
        entityTable: "asset_ha_link", entityId: "link", dedupeKey: "ha_link_missing:link", firstSeenAtMs: now, lastSeenAtMs: now }).run();
    });
    expect(notificationSnapshot({ bell: true }).alerts[0]?.title).toContain("Old pump");
    writeTx(handle.db, tx => tx.update(asset).set({ name: "Heat pump" }).run());
    const title = "Heat pump · Home Assistant device missing";
    for (const bell of [true, false]) {
      expect(notificationSnapshot({ bell })).toMatchObject({ unseen: 1, total: 1, alerts: [
        { id: "alert", title, href: "/equipment/unit?tab=connections&link=link", acknowledgedAtMs: null },
      ] });
    }
    expect(readAlerts(handle.db)[0]?.title).toBe(title);
    expect(handle.db.select().from(appAlert).all()).toMatchObject([{ title: original, lastSeenAtMs: now, resolvedAtMs: null }]);
  });

  it("counts a missing unit once in the bell, keeps each connection actionable and pages by unit", () => {
    writeTx(handle.db, tx => {
      for (const id of ["first", "second"]) {
        tx.insert(asset).values({ id, name: "Identical name", category: "other", status: "installed", createdAtMs: now, updatedAtMs: now }).run();
        for (let n = 0; n < (id === "first" ? 11 : 1); n++) {
          const key = id + n;
          tx.insert(haEntity).values({ registryId: key, entityId: "sensor." + key, domain: "sensor", firstSeenMs: now, lastSeenMs: now }).run();
          tx.insert(assetHaLink).values({ id: key, assetId: id, linkKind: "entity", role: "status", haEntityRegistryId: key,
            linkState: "missing", createdAtMs: now, updatedAtMs: now }).run();
          tx.insert(appAlert).values({ id: key, title: key, kind: "ha_link_missing", severity: "warning", entityTable: "asset_ha_link",
            entityId: key, dedupeKey: key, firstSeenAtMs: now, lastSeenAtMs: now + n, acknowledgedAtMs: key === "first0" ? now : null }).run();
        }
      }
    });
    const first = notificationSnapshot({ bell: true, limit: 1 });
    expect(first).toMatchObject({ total: 2, unseen: 2, hasNext: true });
    expect(first.alerts).toHaveLength(8);
    expect(first.alerts[0]).toMatchObject({ groupSize: 10, linkedAssetName: "Identical name", href: "/equipment/first?tab=connections&link=first10" });
    expect(notificationSnapshot({ bell: true, limit: 1, page: 2 }).alerts.map(a => a.id)).toEqual(["second0"]);
    expect(notificationSnapshot({ bell: true, includeAcknowledged: true }).alerts[0]?.groupSize).toBe(11);
    expect(notificationSnapshot().alerts).toHaveLength(11);
    expect(notificationSnapshot({ includeAcknowledged: true }).alerts).toHaveLength(12);
  });

  it("counts routine connection reviews once, prioritises broken controls and rules, and bounds the review", () => {
    writeTx(handle.db, tx => {
      for (let i = 0; i < 13; i++) {
        const id = "link" + i;
        tx.insert(asset).values({ id, name: "Pump", category: "other", status: "installed", createdAtMs: now, updatedAtMs: now }).run();
        tx.insert(haEntity).values({ registryId: id, entityId: "sensor." + id, domain: "sensor", firstSeenMs: now, lastSeenMs: now, removedAtMs: now }).run();
        tx.insert(assetHaLink).values({ id, assetId: id, linkKind: "entity", role: i === 0 ? "control" : i === 1 ? "battery_level" : "power",
          haEntityRegistryId: id, linkState: "missing", createdAtMs: now, updatedAtMs: now }).run();
        tx.insert(appAlert).values({ id, kind: "ha_link_missing", severity: "warning", entityTable: "asset_ha_link", entityId: id,
          title: "Home Assistant link missing for Pump", dedupeKey: "ha_link_missing:" + id, firstSeenAtMs: now, lastSeenAtMs: now + i }).run();
      }
      tx.insert(conditionRule).values({ id: "rule", kind: "low_battery", scope: "entity", haEntityRegistryId: "link2",
        titleTemplate: "Check", name: "Rule", createdAtMs: now, updatedAtMs: now }).run();
    });
    const first = notificationSnapshot({ bell: true, limit: 3 });
    expect(first).toMatchObject({ total: 4, unseen: 4, hasNext: true });
    expect(first.alerts.map(a => a.id)).toEqual(["link2", "link1", "link0"]);
    const second = notificationSnapshot({ bell: true, limit: 3, page: 2 });
    expect(second.alerts).toHaveLength(8);
    expect(second.alerts.every(a => a.connectionUnits === 10 && a.groupSize === 1)).toBe(true);
    expect(second.alerts[0]?.href).toBe("/equipment/link12?tab=connections&link=link12");
    expect(notificationSnapshot()).toMatchObject({ total: 13, unseen: 13 });
    writeTx(handle.db, tx => tx.update(conditionRule).set({ enabled: false }).run());
    expect(notificationSnapshot({ bell: true })).toMatchObject({ total: 3, unseen: 3 });
  });

  it("keeps background battery diagnostics in All open and promotes them when the home relies on that device", () => {
    writeTx(handle.db, tx => {
      tx.insert(haDevice).values({ deviceId: "detector", firstSeenMs: now, lastSeenMs: now }).run();
      tx.insert(haEntity).values({ registryId: "battery", entityId: "sensor.charge", deviceId: "detector",
        domain: "sensor", firstSeenMs: now, lastSeenMs: now }).run();
      tx.update(haDevice).set({ canonicalBatteryEntityId: "battery" }).run();
      tx.insert(appAlert).values({ id: "gap", title: "Unknown", kind: "stale_sensor", severity: "warning", entityTable: "ha_entity",
        entityId: "battery", dedupeKey: "stale_sensor:entity:battery", firstSeenAtMs: now, lastSeenAtMs: now }).run();
    });
    expect(notificationSnapshot({ bell: true })).toMatchObject({ total: 0, unseen: 0, alerts: [] });
    expect(notificationSnapshot({ includeAcknowledged: true })).toMatchObject({ total: 1, unseen: 0, alerts: [{ acknowledgedAtMs: null }] });
    writeTx(handle.db, tx => tx.insert(conditionRule).values({ id: "rule", kind: "low_battery", scope: "all_batteries",
      titleTemplate: "Check", name: "Rule", createdAtMs: now, updatedAtMs: now }).run());
    expect(notificationSnapshot({ bell: true }).unseen).toBe(1);
    writeTx(handle.db, tx => tx.update(conditionRule).set({ enabled: false }).run());
    expect(notificationSnapshot({ bell: true }).unseen).toBe(0);
    writeTx(handle.db, tx => {
      tx.insert(asset).values({ id: "meter", name: "Meter", category: "other", status: "installed", createdAtMs: now, updatedAtMs: now }).run();
      tx.insert(assetHaLink).values({ id: "link", assetId: "meter", linkKind: "device", role: "status", haDeviceId: "detector",
        linkState: "active", createdAtMs: now, updatedAtMs: now }).run();
    });
    expect(notificationSnapshot({ bell: true }).unseen).toBe(1);
  });

  it("finds old unseen alerts behind more than a hundred newer acknowledged alerts", () => {
    alerts(120, { seen: true, prefix: "seen" });
    alerts(3, { prefix: "unseen", timestamp: now - 100000 });
    const compact = notificationSnapshot({ limit: 8 });
    expect(compact.alerts.map(a => a.id)).toEqual(["unseen-0000", "unseen-0001", "unseen-0002"]);
    expect(compact.total).toBe(3); expect(compact.unseen).toBe(3);
    expect(compact.hasNext).toBe(false);
    expect(readAlerts(handle.db)).toHaveLength(25);
    expect(readAlerts(handle.db)[0]?.acknowledgedAtMs).toBe(now);
  });
  it("reaches every alert across stable bounded pages without duplicates", () => {
    alerts(120); alerts(2, { resolved: true, prefix: "resolved" });
    const first = notificationSnapshot({ page: 1 }), second = notificationSnapshot({ page: 2 }), third = notificationSnapshot({ page: 3 });
    expect([first.alerts.length, second.alerts.length, third.alerts.length]).toEqual([50, 50, 20]);
    expect(first.hasPrevious).toBe(false); expect(first.hasNext).toBe(true);
    expect(third.hasPrevious).toBe(true); expect(third.hasNext).toBe(false);
    const ids = [...first.alerts, ...second.alerts, ...third.alerts].map(a => a.id);
    expect(new Set(ids).size).toBe(120);
    expect(first.total).toBe(120);
    expect(notificationSnapshot({ page: 99 }).page).toBe(3);
    expect(notificationSnapshot({ limit: 8 }).alerts).toHaveLength(8);
  });
  it("applies include-acknowledged before paging while keeping unseen badge count independent", () => {
    alerts(60, { seen: true, prefix: "seen" }); alerts(2, { prefix: "unseen" });
    const all = notificationSnapshot({ includeAcknowledged: true, page: 2 });
    expect(all.total).toBe(62); expect(all.alerts).toHaveLength(12); expect(all.unseen).toBe(2);
    const unseen = notificationSnapshot({ page: 2 });
    expect(unseen.page).toBe(1); expect(unseen.total).toBe(2); expect(unseen.alerts.every(a => a.acknowledgedAtMs === null)).toBe(true);
  });
  it("counts pending changes for both equal household members and excludes inactive requests", () => {
    request({ id: "first" }); request({ id: "second", userId: "second-user" });
    request({ id: "revoked", revoked: true }); request({ id: "old-connection", expiredConnection: true });
    request({ id: "expired-request", expiredRequest: true }); request({ id: "approved", state: "approved" });
    expect(notificationSnapshot().pending).toBe(2);
  });
  it("validates API bounds and keeps notifications authenticated and private", async () => {
    alerts(60);
    const get = (query: string) => GET(new Request(`http://localhost/api/notifications?${query}`), {});
    const response = await get("page=2&limit=50&includeAcknowledged=0");
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ page: 2, total: 60, hasNext: false });
    expect((await get("limit=5000")).status).toBe(400);
    expect((await get("page=-1")).status).toBe(400);
    expect((await get("includeAcknowledged=yes")).status).toBe(400);
    auth.allowed = false; expect((await get("limit=8")).status).toBe(401);
  });
});

it("links a failed Done tap to its task and shows a later attempt again without duplicating the alert", () => {
  const w = makeWorld("2027-01-04T07:00:00Z");
  try {
    setDbForTests(w.handle);
    const { db } = w.handle;
    const assetId = makeAsset(w, { name: "Heat pump" });
    const id = makeOccurrence(w, { assetId, title: "Clean filter", status: "due", dueDate: "2027-01-04" });
    writeTx(db, tx => {
      const dates = { createdAtMs: w.clock.now(), updatedAtMs: w.clock.now() };
      tx.insert(location).values({ id: "home", kind: "property", slug: "home", name: "Home", ...dates }).run();
      tx.insert(location).values({ id: "hall", kind: "room", slug: "hall", name: "Hall", parentId: "home", ...dates }).run();
      tx.update(asset).set({ locationId: "hall" }).where(eq(asset.id, assetId)).run();
    });
    const raise = () => writeTx(db, tx => raiseDoneReviewAlert(tx, w.workerCtx, loadOccurrence(tx, id)));
    const alertId = raise()!;
    const href = `/tasks/${id}?view=record-work`;
    for (const bell of [true, false]) {
      expect(notificationSnapshot({ bell })).toMatchObject({ unseen: 1, total: 1, alerts: [{
        id: alertId, href, severity: "warning", title: expect.stringContaining("Clean filter · Heat pump · Hall"),
        body: expect.stringContaining("Done"), seenCount: 1,
      }] });
    }
    expect(alertHref(readAlerts(db)[0]!)).toBe(href);
    expect(alertHref({ kind: "integrity", entityTable: "maintenance_occurrence", entityId: id })).toBe(`/tasks/${id}`);
    writeTx(db, tx => {
      tx.update(appAlert).set({ acknowledgedAtMs: w.clock.now(), acknowledgedBy: w.marja.id }).where(eq(appAlert.id, alertId)).run();
      tx.update(asset).set({ name: "Upstairs pump" }).where(eq(asset.id, assetId)).run();
    });
    expect(notificationSnapshot({ bell: true }).unseen).toBe(0);
    expect(notificationSnapshot({ includeAcknowledged: true }).alerts[0]?.acknowledgedByName).toBe(w.marja.name);
    w.clock.advanceToLocal("2027-01-11T09:00", w.tz);
    expect(raise()).toBe(alertId);
    expect(notificationSnapshot({ bell: true })).toMatchObject({ unseen: 1, total: 1, alerts: [{
      id: alertId, href, title: expect.stringContaining("Upstairs pump · Hall"), seenCount: 2,
      acknowledgedAtMs: null, acknowledgedByName: null, lastSeenAtMs: w.clock.now(),
    }] });
    expect(db.select().from(appAlert).all()).toMatchObject([{ dedupeKey: `notify_done_review:${id}`, acknowledgedBy: null }]);
  } finally { setDbForTests(handle); w.close(); }
});

it.each(["completed", "skipped", "cancelled"])("resolves only the Done warning for the %s task", status => {
  const w = makeWorld("2027-01-04T07:00:00Z");
  try {
    const { db } = w.handle;
    const assetId = makeAsset(w);
    const planId = makePlan(w, { assetId, rule: { v: 1, kind: "one_off" } });
    const id = makeOccurrence(w, { planId, assetId, status: "due", dueDate: "2027-01-04" });
    const other = makeOccurrence(w, { assetId, status: "due", dueDate: "2027-01-04" });
    const warning = writeTx(db, tx => {
      raiseDoneReviewAlert(tx, w.workerCtx, loadOccurrence(tx, other));
      raiseAppAlert(tx, w.workerCtx, {
        kind: "worker_outage", severity: "error", title: "Clear failed", entityTable: "ha_notify_command",
        entityId: "command", dedupeKey: "notify_abandoned:command",
      });
      return raiseDoneReviewAlert(tx, w.workerCtx, loadOccurrence(tx, id));
    });
    writeTx(db, tx => postpone(tx, w.ctx, id, "2027-01-05"));
    expect(countOpenAlerts(db)).toBe(3);
    w.clock.advanceToLocal("2027-01-05T09:00", w.tz);
    if (status === "completed") {
      completeOccurrence(w.handle, w.ctx, { occurrenceId: id, requestId: "manual-review", completedAtMs: w.clock.now() });
    } else if (status === "skipped") {
      writeTx(db, tx => skip(tx, w.ctx, id));
    } else {
      writeTx(db, tx => cancelPlan(tx, w.ctx, planId));
    }
    expect(writeTx(db, tx => raiseDoneReviewAlert(tx, w.workerCtx, loadOccurrence(tx, id)))).toBeNull();
    expect(readAlerts(db).map(row => row.entityId)).toEqual(["command", other]);
    expect(db.select().from(appAlert).where(eq(appAlert.id, warning!)).get()?.resolvedAtMs).toBe(w.clock.now());
  } finally { w.close(); }
});

it("explains an abandoned send using a fresh directory, without leaking it or creating another alert", async () => {
  const w = makeWorld("2027-01-04T07:00:00Z");
  try {
    setDbForTests(w.handle);
    const device = makeDevice(w, w.lucas.id, { label: "Test phone", notifyService: "notify.mobile_app_original" });
    const planId = makePlan(w, {
      rule: { v: 1, kind: "interval_from_completion", every: 6, unit: "month" },
      anchorDate: "2026-07-04", assignmentMode: "user", assigneeUserId: w.lucas.id,
    });
    makeOccurrence(w, { planId, dueDate: "2027-01-04", assignmentMode: "user", assigneeUserId: w.lucas.id });
    tick(w);
    const reminder = notifyCommands(w)[0]!;
    writeTx(w.handle.db, tx => tx.update(haNotifyCommand).set({ attemptCount: MAX_ATTEMPTS - 1 })
      .where(eq(haNotifyCommand.id, reminder.id)).run());
    const sender = fakeHaSender();
    sender.connected = false;
    expect((await drain(w, sender)).abandoned).toBe(1);
    const bell = () => notificationSnapshot({ bell: true });
    const original = bell().alerts[0]!;
    expect(original.href).toBe("/settings/system");
    writeIntegrationStatus(w.handle, { state: "subscribed", atMs: now, heartbeatAtMs: now });
    storePhoneServices(w.handle.db, { notify: { mobile_app_unclaimed: {} } }, now);
    const review = bell();
    expect(review.alerts).toHaveLength(1);
    expect(review.alerts[0]).toMatchObject({
      id: original.id, href: `/settings/users#phone-${device}`, title: "Reminders can’t reach Test phone",
    });
    expect(JSON.stringify(review)).not.toContain("mobile_app_unclaimed");
    storePhoneServices(w.handle.db, { notify: { mobile_app_original: {} } }, now);
    expect(bell().alerts).toEqual([original]);
  } finally { setDbForTests(handle); w.close(); }
});
