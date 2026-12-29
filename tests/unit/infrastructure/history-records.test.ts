import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import {
  asset, attachment, attachmentLink, completion, householdSetting, location, maintenanceOccurrence,
  maintenancePlan, projectLink, serviceProvider, system, user,
} from "@/db/schema";
import { searchRecords } from "@/server/queries/search";
import { readProject } from "@/server/queries/infrastructure/projects";
import { readAssetDetail } from "@/server/queries/assets/detail";
import { searchLinkCandidates } from "@/server/queries/infrastructure/linkSearch";
import { historyFilterQuery, loadHistory, parseHistoryFilters } from "@/server/queries/maintenance/history";
import { SESSION_USER, seedAsset, seedProject, setupHarness, teardownHarness, type Harness } from "./harness";

vi.mock("server-only", () => ({}));

let h: Harness;
beforeEach(async () => { h = await setupHarness(); });
afterEach(() => teardownHarness(h));

it("reports recorded precision, outcome and performer across History and newest-first completion search", () => {
  const title = "Fixture filter inspection";
  const assetId = seedAsset(h.handle);
  const projectId = seedProject(h.handle);
  const audit = { createdAtMs: 42, updatedAtMs: 42, createdBy: SESSION_USER, updatedBy: SESSION_USER };
  const rows = [
    { id: "month", date: "2026-09-08", time: "2026-09-08T19:00Z", precision: "month", outcome: "partial" },
    { id: "day", date: "2026-09-12", time: "2026-09-12T19:00Z", precision: "day", outcome: "done" },
    { id: "exact", date: "2026-09-19", time: "2026-09-20T04:15Z", precision: "exact", outcome: "done_with_issues" },
    { id: "void", date: "2026-09-24", time: "2026-09-24T19:00Z", precision: "month", outcome: "partial" },
  ] as const;
  writeTx(h.handle.db, (tx) => {
    tx.update(householdSetting).set({ timezone: "America/Los_Angeles" }).run();
    tx.insert(serviceProvider).values({ id: "crew", name: "Fixture service", ...audit }).run();
    tx.insert(user).values({
      id: "technician", name: "Fixture member", email: "fixture-member@example.test", emailVerified: true,
      createdAt: new Date(42), updatedAt: new Date(42),
    }).run();
    for (const row of rows) {
      tx.insert(maintenanceOccurrence).values({
        id: row.id, title, assetId, source: "manual", status: "due", dueDate: row.date,
        originalDueDate: row.date, assignmentMode: "shared", ...audit,
      }).run();
      tx.insert(completion).values({
        id: row.id, occurrenceId: row.id, requestId: row.id, assetId, completedLocalDate: row.date,
        completedAtMs: Date.parse(row.time), completedAtPrecision: row.precision, outcome: row.outcome,
        performedByProviderId: row.id === "month" ? "crew" : null,
        performedByUserId: row.id === "month" ? null : row.id === "day" ? "technician" : SESSION_USER,
        recordedBy: SESSION_USER, ...audit,
      }).run();
      tx.insert(projectLink).values({ id: row.id, projectId, entityKind: "completion", entityId: row.id }).run();
      if (row.id !== "void") {
        tx.update(maintenanceOccurrence).set({
          status: "completed", completionId: row.id, closedAtMs: Date.parse(row.time),
        }).where(eq(maintenanceOccurrence.id, row.id)).run();
      }
    }
    for (const [id, mime] of [["manual-image", "image/png"], ["manual-pdf", "application/pdf"]] as const) {
      tx.insert(attachment).values({
        id, kind: "manual", mime, byteSize: 10, sha256: id, storagePath: id, originalFilename: id, ...audit,
      }).run();
      tx.insert(attachmentLink).values({ id, attachmentId: id, entityKind: "completion", entityId: "day", role: "after" }).run();
    }
    tx.update(completion).set({ voidedAtMs: Date.parse("2026-09-26T19:00Z"), voidReason: "Fixture correction" })
      .where(eq(completion.id, "void")).run();
  });

  const live = loadHistory(h.handle.db, parseHistoryFilters(new URLSearchParams("type=completions&from=2026-09-08&to=2026-09-12")));
  expect(live.map((row) => [row.id, row.precision, row.outcome])).toEqual([["day", "day", "done"], ["month", "month", "partial"]]);
  expect(live[0]?.photoIds).toEqual(["manual-image"]);
  expect(live[1]).toMatchObject({ actorProviderName: "Fixture service", recordedByUserId: SESSION_USER });
  const corrected = loadHistory(h.handle.db, parseHistoryFilters(new URLSearchParams("completion=void")));
  expect(corrected).toMatchObject([{ id: "void", type: "voided", outcome: "partial", precision: "month", voidReason: "Fixture correction" }]);

  const filtered = (range: string) => loadHistory(h.handle.db, parseHistoryFilters(new URLSearchParams(`type=completions&${range}`))).map(row => row.id);
  expect(filtered("from=2026-09-30&to=2026-09-30")).toEqual(["month"]);
  expect(filtered("from=2026-08-31&to=2026-09-01")).toEqual(["month"]);
  expect(filtered("to=2026-08-31")).toEqual([]);
  expect(filtered("from=2026-10-01")).toEqual([]);
  expect(filtered("from=2026-09-30&to=2026-09-01")).toEqual([]);
  expect(historyFilterQuery({ from: "2026-09-30", to: "invalid", completion: "month", target: `asset:${assetId}`, type: ["voided,invalid", "completions"], other: "ignored" }))
    .toBe(`?from=2026-09-30&target=asset%3A${assetId}&type=voided&type=completions`);

  const project = readProject(h.handle.db, projectId)!;
  for (const [id, when, status] of [
    ["month", "Sep 2026", "Partly done"], ["void", "Sep 2026", "Voided · Partly done"],
    ["exact", "19 Sep 2026, 21:15", "Done, with something to watch"],
  ]) {
    const href = `/history/completions/${id}`;
    const label = `${title} · ${when} · ${status}`;
    expect(project.timeline.find(entry => entry.completionId === id)).toMatchObject({ when, status, href });
    expect(project.links.find(link => link.entityId === id)).toMatchObject({ label, href });
    expect(searchLinkCandidates(h.handle.db, "completion", title).candidates).toContainEqual({ id, label });
  }
  expect(searchLinkCandidates(h.handle.db, "completion", "2026-09-08").candidates).toEqual([]);
  const equipment = readAssetDetail(h.handle.db, assetId, { today: "2026-11-01", nowMs: Date.parse("2026-11-01T12:00Z"), batteryThresholdPct: 20, batteryStaleHours: 24 });
  expect(equipment?.completions.find(row => row.id === "month")).toMatchObject({ title, completedAtPrecision: "month", who: "Fixture service · logged by Test User", outcome: "partial" });
  expect(equipment?.completions.find(row => row.id === "void")?.voidedAtMs).not.toBeNull();

  const search = (offset: number) => searchRecords(h.handle.db, title, { kind: "history", limit: 2, offset })[0];
  const first = search(0);
  expect(first?.hasMore).toBe(true);
  expect(first?.hits.map((hit) => [hit.href, hit.secondary])).toEqual([
    ["/history/completions/void", "Voided · Partly done · Sep 2026 · Test User · Test unit"],
    ["/history/completions/exact", "Done, with something to watch · 19 Sep 2026, 21:15 · Test User · Test unit"],
  ]);
  const second = search(2);
  expect(second?.hasMore).toBe(false);
  expect(second?.hits.map((hit) => [hit.href, hit.secondary])).toEqual([
    ["/history/completions/day", "Done · 12 Sep 2026 · Fixture member · logged by Test User · Test unit"],
    ["/history/completions/month", "Partly done · Sep 2026 · Fixture service · logged by Test User · Test unit"],
  ]);
  expect(searchRecords(h.handle.db, "service inspection", { kind: "history" })[0]?.hits.map(hit => hit.id)).toEqual(["month"]);
  expect(searchRecords(h.handle.db, "unit inspection", { kind: "history", limit: 1 })[0]).toMatchObject({
    hasMore: true, hits: [{ id: "void", secondary: expect.stringContaining("Voided") }],
  });
});

it("filters by the serviced unit or recorded system or place before paging, even after a plan moves", () => {
  const { db } = h.handle;
  const audit = { createdAtMs: 42, updatedAtMs: 42, createdBy: SESSION_USER, updatedBy: SESSION_USER };
  const old = seedAsset(h.handle, "Original sensor");
  const next = seedAsset(h.handle, "Replacement sensor");
  const title = "Replace battery";
  writeTx(db, tx => {
    tx.insert(location).values([
      { id: "property", slug: "property", kind: "property", name: "Home", ...audit },
      { id: "house", slug: "house", parentId: "property", kind: "building", name: "House", ...audit },
      { id: "floor", slug: "floor", parentId: "house", kind: "floor", name: "Main", ...audit },
      { id: "kitchen", slug: "kitchen", parentId: "floor", kind: "room", name: "Kitchen", ...audit },
      { id: "shed", slug: "shed", parentId: "floor", kind: "room", name: "Workshop", ...audit },
    ]).run();
    tx.update(asset).set({ locationId: "kitchen" }).where(eq(asset.id, old)).run();
    tx.update(asset).set({ locationId: "shed" }).where(eq(asset.id, next)).run();
    tx.insert(system).values({ id: "entry", name: "Door alarm", kind: "security", ...audit }).run();
    tx.insert(maintenancePlan).values({
      id: "routine", title, assetId: old, assignmentMode: "shared",
      scheduleKind: "one_off", recurrenceJson: '{"v":1,"kind":"one_off"}', ...audit,
    }).run();
    for (const [index, target] of [
      { id: "original", planId: "routine", assetId: old, systemId: null, locationId: null },
      { id: "another", planId: null, assetId: next, systemId: null, locationId: null },
      { id: "alarm", planId: null, assetId: null, systemId: "entry", locationId: null },
      { id: "room", planId: null, assetId: null, systemId: null, locationId: "shed" },
    ].entries()) {
      const { id, planId, assetId } = target;
      const at = Date.parse("2026-10-12T10:00Z") + index;
      tx.insert(maintenanceOccurrence).values({
        ...target, title, source: planId ? "plan" : "manual", status: "due", dueDate: "2026-10-12",
        originalDueDate: "2026-10-12", assignmentMode: "shared", ...audit,
      }).run();
      tx.insert(completion).values({
        id, planId, assetId, occurrenceId: id, requestId: id, completedLocalDate: "2026-10-12",
        completedAtMs: at, performedByUserId: SESSION_USER, notes: id === "original" ? "Read 50% · AA_1" : "Read 500 · AAA1",
        ...audit,
      }).run();
      tx.update(maintenanceOccurrence).set({ status: "completed", closedAtMs: at, completionId: id })
        .where(eq(maintenanceOccurrence.id, id)).run();
    }
    tx.update(maintenancePlan).set({ assetId: next }).where(eq(maintenancePlan.id, "routine")).run();
    // Older rows can also contain other target references. History takes the receipt's unit first.
    tx.update(maintenanceOccurrence).set({ assetId: next, locationId: "shed", systemId: "entry" })
      .where(eq(maintenanceOccurrence.id, "original")).run();
  });

  const hits = (query: string, offset = 0) => searchRecords(db, query, { kind: "history", limit: 1, offset })[0];
  expect(hits("kitchen battery")).toMatchObject({
    hasMore: false, hits: [{ id: "original", secondary: expect.stringContaining("Original sensor · Kitchen") }],
  });
  expect(hits("replacement battery")?.hits[0]?.id).toBe("another");
  expect(hits("alarm battery")).toMatchObject({
    hasMore: false, hits: [{ id: "alarm", secondary: expect.stringContaining("Door alarm") }],
  });
  expect(hits("Workshop battery")).toMatchObject({
    hasMore: true, hits: [{ id: "room", secondary: expect.stringContaining("Workshop") }],
  });
  expect(hits("Workshop battery", 1)).toMatchObject({
    hasMore: false, hits: [{ id: "another", secondary: expect.stringContaining("Replacement sensor · Workshop") }],
  });
  expect(hits("Battery 50%")).toMatchObject({ hasMore: false, hits: [{ id: "original" }] });
  expect(hits("AA_1")).toMatchObject({ hasMore: false, hits: [{ id: "original" }] });
  expect(hits("kitchen alarm")).toBeUndefined();
});
