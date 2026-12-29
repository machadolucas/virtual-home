/**
 * Reorder suggestions — §1.8 (thresholds, targets, lead times) and §1.5 (`asset_consumable`
 * feeding upcoming demand).
 *
 * The interesting property is the horizon: demand comes from the open occurrences that actually
 * exist, never from a speculatively re-run recurrence rule, so every assertion here is about which
 * tasks a date range does and does not sweep in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { maintenanceOccurrence, part, shoppingRequest } from "@/db/schema";
import { ValidationError } from "@/domain/errors";
import { instantOf } from "@/domain/time";
import { purchase } from "@/domain/inventory";
import { partsToReorder, reorderSuggestions } from "@/domain/reorder";
import { makeFixture, START_DATE, type Fixture } from "./fixtures-inventory";

/** 30 days from the fixture date: 2026-06-10 → 2026-07-10 inclusive. */
const HORIZON = { horizonDays: 30, today: START_DATE };

describe("reorderSuggestions", () => {
  let f: Fixture;

  beforeEach(() => {
    f = makeFixture();
  });

  afterEach(() => {
    f.close();
  });

  const suggestions = (options = HORIZON) => f.tx((tx) => reorderSuggestions(tx, options));
  const row = (partId: string, options = HORIZON) => {
    const found = suggestions(options).find((line) => line.partId === partId);
    if (!found) throw new Error(`no suggestion row for ${partId}`);
    return found;
  };

  describe("inputs", () => {
    it("refuses a non-positive or fractional horizon", () => {
      for (const horizonDays of [0, -1, 1.5]) {
        expect(() => suggestions({ horizonDays, today: START_DATE })).toThrow(ValidationError);
      }
    });

    it("refuses a today that is not a local date", () => {
      expect(() => suggestions({ horizonDays: 30, today: "10.6.2026" })).toThrow(
        /YYYY-MM-DD/,
      );
    });
  });

  describe("the whole shelf, with the urgent rows marked", () => {
    it("lists every stocked part by name, suggesting nothing when there is no demand", () => {
      const zinc = f.addPart({ name: "Zinc washer" });
      const aaa = f.addPart({ name: "AAA alkaline" });
      f.tx((tx) => purchase(tx, f.ctx, { partId: aaa, qtyMilli: 4_000 }));

      const all = suggestions();
      expect(all.map((line) => line.partId)).toEqual([aaa, zinc]);
      expect(all.map((line) => line.suggest)).toEqual([false, false]);
      expect(all[0]?.onHandMilli).toBe(4_000);
      expect(all[0]?.expectedDemandMilli).toBe(0);
      expect(all[0]?.projectedBalanceMilli).toBe(4_000);
      expect(all[0]?.suggestedOrderMilli).toBe(0);
      expect(all[0]?.reason).toBe("4 pcs left");
      // A part nobody has ever bought is still listed — at zero, which is the point.
      expect(all[1]?.onHandMilli).toBe(0);
      expect(all[1]?.suggestedOrderMilli).toBe(0);
    });

    it("buys enough for the request and forecast without counting the same purchase twice", () => {
      const partId = f.addPart({ name: "Synthetic bulb", reorderThresholdMilli: 3000, reorderTargetMilli: 5000 });
      f.tx(tx => tx.insert(shoppingRequest).values({ partId, remainingMilli: 2000, version: "first", createdAtMs: 1, updatedAtMs: 1 }).run());
      expect(row(partId)).toMatchObject({ suggest: true, suggestedOrderMilli: 5000, projectedBalanceMilli: 0,
        request: { remainingMilli: 2000, version: "first" }, reason: expect.stringContaining("One-time request for 2 pcs") });
      f.tx(tx => tx.update(shoppingRequest).set({ remainingMilli: 8000, version: "second" }).where(eq(shoppingRequest.partId, partId)).run());
      expect(row(partId).suggestedOrderMilli).toBe(8000);
      f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 12000 }));
      expect(row(partId)).toMatchObject({ onHandMilli: 12000, suggestedOrderMilli: 8000 });
    });

    it("skips a not_stocked kit (a pure bill of materials) and an archived part", () => {
      const bom = f.addPart({ name: "Service kit (BOM only)", isKit: true, stockMode: "not_stocked" });
      const gone = f.addPart({ name: "Discontinued filter" });
      const live = f.addPart({ name: "Live filter" });
      f.tx((tx) =>
        tx.update(part).set({ archivedAtMs: f.clock.now() }).where(eq(part.id, gone)).run(),
      );

      expect(suggestions().map((line) => line.partId)).toEqual([live]);
      expect(suggestions().some((line) => line.partId === bom)).toBe(false);
    });

    it("without a threshold, only a projected shortfall is worth acting on", () => {
      const partId = f.addPart({ name: "Filter" });
      f.tx((tx) => purchase(tx, f.ctx, { partId, qtyMilli: 1_000 }));
      const planId = f.addPlan({ title: "Change the filter" });
      f.addPlanMaterial(planId, partId, 2_000);
      f.addOccurrence({ planId, title: "Change the filter", dueDate: "2026-06-20" });

      const line = row(partId);
      expect(line.expectedDemandMilli).toBe(2_000);
      expect(line.projectedBalanceMilli).toBe(-1_000);
      expect(line.suggest).toBe(true);
      // No target and no threshold: buy enough to serve the horizon.
      expect(line.suggestedOrderMilli).toBe(1_000);
      expect(line.reason).toContain("1 pc left");
      expect(line.reason).toContain("1 task in 30 days needs 2 pcs");
      expect(line.reason).toContain("short by 1 pc");
    });

    it("shows today's shelf and buys only the shortage before the next receipt", () => {
      const partId = f.addPart({ name: "Replacement filter" });
      f.tx(tx => {
        for (const [date, count] of [["2026-06-10", 1], ["2026-06-20", 3], ["2026-07-11", 5]] as const) {
          purchase(tx, f.ctx, { partId, qtyMilli: count * 1000, occurredAtMs: instantOf(date, "12:00", f.ctx.tz) });
        }
      });
      const planId = f.addPlan({ title: "Replace filters" });
      f.addPlanMaterial(planId, partId, 2000);
      f.addOccurrence({ planId, title: "Replace filters", dueDate: "2026-06-19" });

      const line = row(partId);
      expect(line.onHandMilli).toBe(1000);
      expect(line.projectedBalanceMilli).toBe(2000);
      expect(line.suggestedOrderMilli).toBe(1000);
      expect(line.reason).toContain("3 pcs due in");
      expect(line.reason).toContain("short by 1 pc on 2026-06-19");
    });

    it("uses a receipt due on the task date, even though it has yet to reach the shelf", () => {
      const partId = f.addPart({ name: "Lamp" });
      f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 1000, occurredAtMs: instantOf("2026-07-10", "12:00", f.ctx.tz) }));
      const planId = f.addPlan({ title: "Change lamp" });
      f.addPlanMaterial(planId, partId, 1000);
      f.addOccurrence({ planId, title: "Change lamp", dueDate: "2026-07-10" });
      expect(row(partId)).toMatchObject({ onHandMilli: 0, suggest: false, projectedBalanceMilli: 0 });
    });

    it("buys only the missing quantity when nothing is in stock", () => {
      const partId = f.addPart({ name: "Filter" });
      const planId = f.addPlan({ title: "Change both filters" });
      f.addPlanMaterial(planId, partId, 2_000);
      f.addOccurrence({ planId, title: "Change both filters", dueDate: "2026-06-20" });

      expect(row(partId).suggestedOrderMilli).toBe(2_000);
    });

    it("rounds only the final order for fractional legacy settings and demand on whole units", () => {
      const partId = f.addPart({ name: "Seal", reorderThresholdMilli: 500, reorderTargetMilli: 1500 });
      expect(row(partId)).toMatchObject({
        reorderThresholdMilli: 500, reorderTargetMilli: 1500, projectedBalanceMilli: 0, suggestedOrderMilli: 2000,
      });
      const planId = f.addPlan({ title: "Use seals" });
      f.addPlanMaterial(planId, partId, 1250);
      f.addOccurrence({ planId, title: "Use seals", dueDate: "2026-06-20" });
      expect(row(partId)).toMatchObject({
        expectedDemandMilli: 1250, projectedBalanceMilli: -1250, suggestedOrderMilli: 3000,
        reason: expect.stringContaining("short by 1.25 pcs"),
      });
    });

    it("includes the request before rounding and keeps estimated amounts fractional", () => {
      const partId = f.addPart({ name: "Seal", reorderThresholdMilli: 500 });
      f.tx(tx => tx.insert(shoppingRequest).values({
        partId, remainingMilli: 1001, version: "legacy", createdAtMs: f.clock.now(), updatedAtMs: f.clock.now(),
      }).run());
      expect(row(partId)).toMatchObject({ suggestedOrderMilli: 2000, request: { remainingMilli: 1001 } });
      const liquid = f.addPart({ name: "Cleaner", unit: "l", trackingMode: "estimated", reorderThresholdMilli: 500 });
      expect(row(liquid).suggestedOrderMilli).toBe(500);
    });

    it("preserves fractional demand and shortfalls", () => {
      const partId = f.addPart({ name: "Oil", unit: "l", trackingMode: "measured" });
      f.tx((tx) => purchase(tx, f.ctx, { partId, qtyMilli: 1_000 }));
      const planId = f.addPlan({ title: "Change the oil" });
      f.addPlanMaterial(planId, partId, 1_005);
      f.addOccurrence({ planId, title: "Change the oil", dueDate: "2026-06-20" });

      expect(row(partId).suggestedOrderMilli).toBe(5);
      expect(row(partId).reason).toContain("short by 0.005 l");
    });

    it("with a threshold, buys back up to the target and names the lead time", () => {
      const partId = f.addPart({
        name: "HEPA filter F7",
        reorderThresholdMilli: 2_000,
        reorderTargetMilli: 6_000,
        leadTimeDays: 14,
      });
      f.tx((tx) => purchase(tx, f.ctx, { partId, qtyMilli: 1_000 }));

      const line = row(partId);
      expect(line.projectedBalanceMilli).toBe(1_000);
      expect(line.suggest).toBe(true);
      expect(line.suggestedOrderMilli).toBe(5_000);
      expect(line.reorderThresholdMilli).toBe(2_000);
      expect(line.reorderTargetMilli).toBe(6_000);
      expect(line.leadTimeDays).toBe(14);
      expect(line.reason).toContain("below the reorder threshold of 2 pcs");
      expect(line.reason).toContain("lead time 14 days");
    });

    it("counts demand from two plans and orders back to the target", () => {
      const partId = f.addPart({
        name: "Filter",
        reorderThresholdMilli: 1_000,
        reorderTargetMilli: 4_000,
      });
      f.tx((tx) => purchase(tx, f.ctx, { partId, qtyMilli: 2_000 }));
      for (const title of ["Supply filter", "Extract filter"]) {
        const planId = f.addPlan({ title });
        f.addPlanMaterial(planId, partId, 1_000);
        f.addOccurrence({ planId, title, dueDate: "2026-06-25" });
      }

      const line = row(partId);
      expect(line.demandSources).toHaveLength(2);
      expect(line.expectedDemandMilli).toBe(2_000);
      expect(line.projectedBalanceMilli).toBe(0);
      expect(line.suggest).toBe(true);
      expect(line.suggestedOrderMilli).toBe(4_000);
      expect(line.reason).toContain("2 tasks in 30 days need 2 pcs");
    });
  });

  describe("required and optional amounts", () => {
    it("keeps optional tasks visible without using the stock needed for a required task", () => {
      const partId = f.addPart({ name: "Seal" });
      f.tx(tx => purchase(tx, f.ctx, { partId, qtyMilli: 1000 }));
      const optional = f.addPlan({ title: "Check seals" });
      f.addPlanMaterial(optional, partId, 2000, false);
      const first = f.addOccurrence({ planId: optional });
      const required = f.addPlan({ title: "Replace seal" });
      f.addPlanMaterial(required, partId, 1000);
      const second = f.addOccurrence({ planId: required, dueDate: "2026-06-11" });

      const forecast = row(partId);
      expect(forecast).toMatchObject({
        expectedDemandMilli: 1000, projectedBalanceMilli: 0, suggest: false, suggestedOrderMilli: 0,
        demandSources: [
          { occurrenceId: first, qtyMilli: 2000, isRequired: false },
          { occurrenceId: second, qtyMilli: 1000, isRequired: true },
        ],
      });
      expect(forecast.reason).toContain("1 task in 30 days needs 1 pc");
      expect(forecast.reason).toContain("2 pcs optional (excluded)");
    });

    it("does not invent a shortage before a future delivery when the plan makes a procedure supply optional", () => {
      const partId = f.addPart({ name: "Oil", unit: "l", trackingMode: "measured" });
      const { procedureId, versionId } = f.addProcedure({ materials: [{ partId, qtyMilli: 1000 }] });
      const planId = f.addPlan({ title: "Inspect oil", procedureId });
      f.addPlanMaterial(planId, partId, 625, false);
      f.addOccurrence({ planId, procedureVersionId: versionId });
      f.tx(tx => purchase(tx, f.ctx, {
        partId, qtyMilli: 2000, occurredAtMs: instantOf("2026-06-15", "12:00", f.ctx.tz),
      }));

      const forecast = row(partId);
      expect(forecast).toMatchObject({
        expectedDemandMilli: 0, projectedBalanceMilli: 2000, suggest: false,
        demandSources: [{ qtyMilli: 625, isRequired: false }],
      });
      expect(forecast.reason).toContain("0.625 l optional (excluded)");
      expect(forecast.reason).toContain("2 l due in");
      expect(forecast.reason).not.toMatch(/short by|needs?/);
    });

    it("still covers a threshold or explicit shopping request when the only task is optional", () => {
      const partId = f.addPart({ name: "Filter", reorderThresholdMilli: 1000, reorderTargetMilli: 2000 });
      const planId = f.addPlan({ title: "Inspect filters" });
      f.addPlanMaterial(planId, partId, 4000, false);
      f.addOccurrence({ planId });
      expect(row(partId)).toMatchObject({ expectedDemandMilli: 0, suggestedOrderMilli: 2000 });
      f.tx(tx => tx.insert(shoppingRequest).values({
        partId, remainingMilli: 3000, version: "first", createdAtMs: 1, updatedAtMs: 1,
      }).run());
      expect(row(partId)).toMatchObject({ suggestedOrderMilli: 3000, reason: expect.stringContaining("One-time request") });
    });

    it("reads each material source once for a mix of plans and battery tasks", () => {
      const filter = f.addPart({ name: "Filter" });
      const battery = f.addPart({ name: "AAA" });
      const fallback = f.addPart({ name: "Coin cell" });
      const { procedureId, versionId } = f.addProcedure({ materials: [{ partId: filter, qtyMilli: 1000 }] });
      const rule = f.addConditionRule({ defaultPartId: fallback });
      for (let i = 0; i < 24; i++) {
        const assetId = f.addAsset({ name: `Sensor ${i}` });
        if (i % 2 === 0) f.addConsumable(assetId, battery, "battery", 2000);
        f.addOccurrence({ source: "condition", conditionRuleId: rule, assetId });
        const planId = f.addPlan({ title: `Service ${i}`, assetId, procedureId });
        if (i % 2 === 0) f.addPlanMaterial(planId, filter, 3000, false);
        f.addOccurrence({ planId, procedureVersionId: versionId, assetId });
      }

      const prepare = vi.spyOn(f.handle.sqlite, "prepare");
      try {
        const forecasts = new Map(suggestions().map(item => [item.partId, item]));
        expect(forecasts.get(filter)?.expectedDemandMilli).toBe(12_000);
        expect(forecasts.get(filter)?.demandSources).toHaveLength(24);
        expect(forecasts.get(battery)?.expectedDemandMilli).toBe(24_000);
        expect(forecasts.get(fallback)?.expectedDemandMilli).toBe(12_000);
        expect(prepare.mock.calls.filter(([statement]) => /^select/i.test(statement)).length).toBeLessThanOrEqual(8);
      } finally {
        prepare.mockRestore();
      }
    });
  });

  describe("which tasks the horizon sweeps in", () => {
    /** One plan needing `qtyMilli` of `partId`, with one open occurrence on `dueDate`. */
    function taskDue(partId: string, dueDate: string, qtyMilli = 1_000): string {
      const planId = f.addPlan({ title: `Task ${dueDate}` });
      f.addPlanMaterial(planId, partId, qtyMilli);
      return f.addOccurrence({ planId, title: `Task ${dueDate}`, dueDate, status: "pending" });
    }

    it("includes the last day of the horizon and excludes the day after", () => {
      const partId = f.addPart({ name: "Filter" });
      const inside = taskDue(partId, "2026-07-10");
      taskDue(partId, "2026-07-11");

      const line = row(partId);
      expect(line.demandSources.map((source) => source.occurrenceId)).toEqual([inside]);
      expect(line.expectedDemandMilli).toBe(1_000);
    });

    it("includes an overdue task: a due date in the past is still inside the horizon", () => {
      const partId = f.addPart({ name: "Filter" });
      const overdue = taskDue(partId, "2026-05-01");

      const line = row(partId);
      expect(line.demandSources.map((source) => source.occurrenceId)).toEqual([overdue]);
    });

    it("ignores a task that is already closed", () => {
      const partId = f.addPart({ name: "Filter" });
      const occurrenceId = taskDue(partId, "2026-06-20");
      f.tx((tx) =>
        tx
          .update(maintenanceOccurrence)
          .set({ status: "cancelled", closedAtMs: f.clock.now(), closeReason: "plan_cancelled" })
          .where(eq(maintenanceOccurrence.id, occurrenceId))
          .run(),
      );

      expect(row(partId).demandSources).toEqual([]);
      expect(row(partId).expectedDemandMilli).toBe(0);
    });

    it("reports each demand source with the task that needs it", () => {
      const partId = f.addPart({ name: "Filter" });
      const occurrenceId = taskDue(partId, "2026-06-20", 2_000);

      expect(row(partId).demandSources).toEqual([
        {
          kind: "plan",
          occurrenceId,
          title: "Task 2026-06-20",
          dueDate: "2026-06-20",
          qtyMilli: 2_000,
          isRequired: true,
        },
      ]);
    });

    it("counts a battery task's demand from asset_consumable", () => {
      const partId = f.addPart({ name: "AAA alkaline" });
      f.tx((tx) => purchase(tx, f.ctx, { partId, qtyMilli: 1_000 }));
      const assetId = f.addAsset({ name: "Master bedroom smoke alarm" });
      f.addConsumable(assetId, partId, "battery", 2_000);
      const ruleId = f.addConditionRule({ scope: "asset", assetId });
      const occurrenceId = f.addOccurrence({
        assetId,
        source: "condition",
        conditionRuleId: ruleId,
        title: "Replace battery: Master bedroom smoke alarm",
        dueDate: START_DATE,
      });

      const line = row(partId);
      expect(line.expectedDemandMilli).toBe(2_000);
      expect(line.demandSources).toHaveLength(1);
      expect(line.demandSources[0]?.kind).toBe("condition");
      expect(line.demandSources[0]?.occurrenceId).toBe(occurrenceId);
      expect(line.projectedBalanceMilli).toBe(-1_000);
      expect(line.suggest).toBe(true);
    });

    it("a longer horizon sees a task a shorter one does not", () => {
      const partId = f.addPart({ name: "Filter" });
      taskDue(partId, "2026-08-01");

      expect(row(partId, { horizonDays: 30, today: START_DATE }).expectedDemandMilli).toBe(0);
      expect(row(partId, { horizonDays: 90, today: START_DATE }).expectedDemandMilli).toBe(1_000);
    });
  });

  describe("kits count in kits", () => {
    it("labels a stocked kit in kits, not pieces", () => {
      const kitId = f.addPart({ name: "Service kit", isKit: true });
      const componentId = f.addPart({ name: "Filter" });
      f.addKit(kitId, componentId, 2_000);
      f.tx((tx) => purchase(tx, f.ctx, { partId: kitId, qtyMilli: 1_000 }));
      const planId = f.addPlan({ title: "Annual service" });
      f.addPlanMaterial(planId, kitId, 2_000);
      f.addOccurrence({ planId, title: "Annual service", dueDate: "2026-06-20" });

      const line = row(kitId);
      expect(line.isKit).toBe(true);
      expect(line.reason).toContain("1 kit left");
      expect(line.reason).toContain("needs 2 kits");
      expect(line.reason).toContain("short by 1 kit");
    });
  });

  describe("partsToReorder", () => {
    it("returns only the rows worth acting on", () => {
      const short = f.addPart({ name: "Short filter", reorderThresholdMilli: 2_000 });
      const fine = f.addPart({ name: "Well stocked filter", reorderThresholdMilli: 1_000 });
      f.tx((tx) => {
        purchase(tx, f.ctx, { partId: short, qtyMilli: 1_000 });
        purchase(tx, f.ctx, { partId: fine, qtyMilli: 9_000 });
      });

      expect(suggestions()).toHaveLength(2);
      const acting = f.tx((tx) => partsToReorder(tx, HORIZON));
      expect(acting.map((line) => line.partId)).toEqual([short]);
    });
  });
});
