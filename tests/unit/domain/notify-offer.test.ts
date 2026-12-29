import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, assetPlacement, householdSetting, location, modelNode, modelRevision, part, planMaterial, system } from "@/db/schema";
import { evaluateBatterySignal } from "@/domain/condition";
import { purchase } from "@/domain/inventory";
import { backoffFor } from "@/domain/notify/outbox";
import {
  ACTION_DONE, decideActions, equipmentLabel, quickDoneOffer, storedDoneDigest, storedNotificationOffer,
} from "@/domain/notify/payload";
import { runNotificationTick } from "@/domain/notify/tick";
import { loadOccurrence } from "@/domain/occurrence";
import { instantOf } from "@/domain/time";
import { addStock, makeAsset, makeDevice, makeOccurrence, makePart, makePlan, makeWorld, type TestWorld } from "./fixtures";
import { makeFixture, START_DATE, type Fixture } from "./fixtures-inventory";
import { drain, fakeHaSender, notifyCommands, payloadOf, slotsOf, tick } from "./notify-helpers";

describe("Done on each phone", () => {
  let w: TestWorld;
  let planId: string;

  beforeEach(() => {
    w = makeWorld("2027-01-04T07:00:00Z");
    makeDevice(w, w.lucas.id);
    const assetId = makeAsset(w, { name: "Air handler" });
    const partId = makePart(w, { name: "Filter" });
    addStock(w, partId, 5000);
    const assignment = { assetId, assignmentMode: "user" as const, assigneeUserId: w.lucas.id };
    planId = makePlan(w, {
      ...assignment, rule: { v: 1, kind: "one_off" }, materials: [{ partId, qtyMilli: 1000 }],
    });
    makeOccurrence(w, { ...assignment, planId, dueDate: "2027-01-04" });
  });

  afterEach(() => w.close());

  function setQuantity(qtyMilli: number) {
    writeTx(w.handle.db, tx => tx.update(planMaterial).set({ qtyMilli }).where(eq(planMaterial.planId, planId)).run());
  }

  it("offers only the deduction shown on the phone and validates the stored action and digest together", async () => {
    tick(w);
    const sender = fakeHaSender();
    await drain(w, sender);
    const sent = sender.calls[0]!;
    const { message, data } = payloadOf(sent);
    expect(message).toBe("Done deducts 1 × Filter · Air handler · Due today");
    const digest = storedDoneDigest(sent.payloadJson);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(storedNotificationOffer(sent.payloadJson)).toMatchObject({
      ...data.action_data, actions: ["URI", "vh_snooze", "vh_done"], doneDigest: digest,
    });
    const changed = (actions: typeof data.actions, doneDigest?: string) =>
      JSON.stringify({ doneDigest, data: { actions, action_data: data.action_data } });
    expect(storedDoneDigest(changed(data.actions.filter(action => action.action !== ACTION_DONE), digest!))).toBeNull();
    expect(storedDoneDigest(changed(data.actions, "invalid"))).toBeNull();
    expect(storedDoneDigest("broken")).toBeNull();
    expect(storedNotificationOffer(changed(data.actions))).toMatchObject({
      actions: ["URI", "vh_snooze", "vh_done"], doneDigest: null,
    });
  });

  it("downgrades changed but stocked work and never restores Done on another retry of that nonce", async () => {
    tick(w);
    const original = notifyCommands(w)[0]!;
    const sender = fakeHaSender();
    sender.connected = false;
    await drain(w, sender);
    expect(storedDoneDigest(original.payloadJson)).toBeTruthy();
    setQuantity(2000);
    w.clock.advance(backoffFor(1));
    await drain(w, sender);
    expect(storedDoneDigest(notifyCommands(w)[0]!.payloadJson)).toBeNull();
    setQuantity(1000);
    sender.connected = true;
    w.clock.advance(backoffFor(2));
    await drain(w, sender);
    const sent = sender.calls[0]!;
    expect(sent.id).toBe(original.id);
    const { data, message } = payloadOf(sent);
    expect(data.action_data?.nonce).toBe(payloadOf(original).data.action_data?.nonce);
    expect(JSON.parse(sent.payloadJson)).not.toHaveProperty("doneDigest");
    expect(data.actions.map(action => action.title)).toEqual(["Open", "Snooze 1 day", "Complete…"]);
    expect(data.actions[2]?.uri).toContain("?view=record-work");
    expect(message).not.toContain("deducts");
    expect(slotsOf(w, sent.recipientStateId!)[0]?.offeredActionsJson).not.toContain(ACTION_DONE);
  });

  it("preserves the first phone's sent offer when a sibling needs a different button", async () => {
    makeDevice(w, w.lucas.id);
    tick(w);
    const sender = fakeHaSender();
    expect((await drain(w, sender, "w1", 1)).slotsSent).toBe(0);
    const first = sender.calls[0]!;
    setQuantity(2000);
    expect((await drain(w, sender)).slotsSent).toBe(1);
    const second = sender.calls[1]!;
    expect(second.slotId).toBe(first.slotId);
    expect(storedDoneDigest(second.payloadJson)).toBeNull();
    expect(storedDoneDigest(first.payloadJson)).toBeTruthy();
    expect(notifyCommands(w).find(row => row.id === first.id)?.payloadJson).toBe(first.payloadJson);
    expect(slotsOf(w, first.recipientStateId!)[0]?.offeredActionsJson).toContain(ACTION_DONE);
  });
});

describe("quick completion eligibility", () => {
  let f: Fixture;
  beforeEach(() => { f = makeFixture(); });
  afterEach(() => f.close());

  function offer(id: string) {
    return f.tx(tx => quickDoneOffer(tx, loadOccurrence(tx, id), START_DATE));
  }

  it("uses the plan override, skips optional and unrelated supplies, and excludes tomorrow's stock", () => {
    const assetId = f.addAsset({ name: "Pump" });
    const partId = f.addPart({ name: "Oil", trackingMode: "measured", unit: "l" });
    const extra = f.addPart({ name: "Seal" });
    f.addConsumable(assetId, extra, "filter", 1000);
    const { procedureId, versionId } = f.addProcedure({
      materials: [{ partId, qtyMilli: 1000 }, { partId: extra, qtyMilli: 1000 }],
    });
    const planId = f.addPlan({ title: "Oil pump", assetId, procedureId });
    f.addPlanMaterial(planId, partId, 250);
    f.addPlanMaterial(planId, extra, 1000, false);
    const id = f.addOccurrence({ assetId, planId, procedureVersionId: versionId });
    f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 1000, occurredAtMs: instantOf("2026-06-11", "09:00", f.tz) }));
    expect(offer(id)).toBeNull();
    f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 250 }));
    expect(offer(id)?.summary).toBe("Done deducts 0.25 l Oil");
    f.tx(tx => tx.update(part).set({ name: "Oil".repeat(34) }).where(eq(part.id, partId)).run());
    expect(offer(id)).toBeNull();
    f.tx(tx => tx.update(part).set({ name: "Oil", archivedAtMs: f.clock.now() }).where(eq(part.id, partId)).run());
    expect(offer(id)).toBeNull();
  });

  it("requires the only open lot to cover the full deduction on its own", () => {
    const partId = f.addPart({ name: "Tablet", tracksLots: true });
    const planId = f.addPlan({ title: "Clean tank" });
    f.addPlanMaterial(planId, partId, 2000);
    const id = f.addOccurrence({ planId });
    const lotId = f.addLot(partId, { label: "Box A" });
    const sealed = f.addLot(partId, { label: "Box B", isOpen: false });
    f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 1000, lotId }));
    f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 3000, lotId: sealed }));
    expect(offer(id)).toBeNull();
    f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 1000, lotId }));
    expect(offer(id)?.summary).toBe("Done deducts 2 × Tablet (Box A)");
    f.addLot(partId, { label: "Box C" });
    expect(offer(id)).toBeNull();
  });

  it("uses the battery rule fallback and withdraws Done after recovery", () => {
    const assetId = f.addAsset({ name: "Alarm" });
    const entityRegistryId = f.addEntity({ entityId: "sensor.alarm_battery", deviceId: f.addDevice() });
    f.linkAsset(assetId, { entityRegistryId, role: "battery_level" });
    const partId = f.addPart({ name: "AAA" });
    f.addConditionRule({ defaultPartId: partId, sustainMinutes: 0, clearSustainMinutes: 0 });
    const reading = (rawState: string) => evaluateBatterySignal(f.handle, f.workerCtx, {
      entityRegistryId, rawState, lastUpdatedMs: f.clock.now(),
    });
    const id = reading("10").occurrenceId!;
    f.addNotifyDevices();
    runNotificationTick({ handle: f.handle, clock: f.clock, workerId: "test" });
    expect(offer(id)).toBeNull();
    f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 1000 }));
    expect(offer(id)?.summary).toBe("Done deducts 1 × AAA");
    f.clock.advance(60_000);
    expect(reading("85").action).toBe("episode_closed");
    expect(offer(id)).toBeNull();
  });

  it("uses a current House room in reminders and rechecks the offer if the marker moves", () => {
    const assetId = f.addAsset({ name: "Sensor", locationId: null });
    const id = f.addOccurrence({ assetId, title: "Check connection" });
    const occ = loadOccurrence(f.db, id);
    const revisionId = newId();
    const stamp = { createdAtMs: f.clock.now(), updatedAtMs: f.clock.now() };
    f.tx(tx => {
      tx.insert(modelRevision).values({ id: revisionId, modelId: "test", status: "current", contentHash: "house",
        schemaVersion: "1.0", generatedAtMs: 1, importedAtMs: 1, coordinateSystemJson: "{}", nodeCount: 2 }).run();
      tx.update(householdSetting).set({ currentModelRevisionId: revisionId, currentModelId: "test" }).run();
      for (const [kind, name] of [["room", "Workshop"], ["floor", "Main level"]] as const) {
        tx.insert(modelNode).values({ id: newId(), revisionId, nodeId: kind, name, kind }).run();
        tx.insert(location).values({ id: newId(), parentId: f.locationId, kind, name, slug: kind,
          modelRevisionId: revisionId, modelNodeId: kind, ...stamp }).run();
      }
      tx.insert(assetPlacement).values({ id: newId(), assetId, placementKind: "body",
        modelNodeId: "room", modelRevisionId: revisionId, posX: 1, posY: 2, posZ: 3, ...stamp }).run();
    });
    expect(equipmentLabel(f.db, occ)).toBe("Sensor · Workshop");
    const first = offer(id);
    expect(first).not.toBeNull();
    f.tx(tx => tx.update(assetPlacement).set({ needsReconciliation: true }).where(eq(assetPlacement.assetId, assetId)).run());
    expect(equipmentLabel(f.db, occ)).toBe("Sensor");
    expect(offer(id)?.digest).not.toBe(first?.digest);
    f.tx(tx => tx.update(assetPlacement).set({ needsReconciliation: false, modelNodeId: "floor" })
      .where(eq(assetPlacement.assetId, assetId)).run());
    expect(equipmentLabel(f.db, occ)).toBe("Sensor");
    f.tx(tx => tx.update(asset).set({ locationId: f.locationId }).where(eq(asset.id, assetId)).run());
    expect(equipmentLabel(f.db, occ)).toBe("Sensor · Test property");
  });

  it("names non-equipment targets once and avoids a second Open link for work needing review", () => {
    const occ = loadOccurrence(f.db, f.addOccurrence({}));
    expect(equipmentLabel(f.db, occ)).toBe("Test property");
    const id = newId();
    f.tx(tx => tx.insert(system).values({
      id, name: "Ventilation", kind: "ventilation", createdAtMs: f.clock.now(), updatedAtMs: f.clock.now(),
    }).run());
    const task = { ...occ, systemId: id, locationId: null };
    expect(equipmentLabel(f.db, task)).toBe("Ventilation");
    expect(equipmentLabel(f.db, { ...task, title: "Inspect ventilation" })).toBeNull();
    f.tx(tx => tx.update(system).set({ status: "decommissioned" }).where(eq(system.id, id)).run());
    expect(quickDoneOffer(f.db, task, START_DATE)).toBeNull();
    for (const change of [{ blockedReason: "Waiting" }, { serviceBookingId: "visit" }, { source: "condition" as const }]) {
      const review = { ...occ, ...change };
      expect(quickDoneOffer(f.db, review, START_DATE)).toBeNull();
      expect(decideActions(review, "https://vh.example", false).map(item => item.title)).toEqual(["Open", "Snooze 1 day"]);
    }
  });
});
