import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EquipmentPage from "@/app/(app)/equipment/page";
import SystemsPage from "@/app/(app)/equipment/systems/page";
import { writeTx } from "@/db/client";
import { asset, system, systemAsset } from "@/db/schema";
import { MAIN_NAV, NAV_GROUPS, sectionActive } from "@/ui/shell/nav";
import { makeOccurrence, makeWorld, type TestWorld } from "../../domain/fixtures";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  usePathname: () => pathname, useRouter: () => ({}), useSearchParams: () => params,
}));
vi.mock("@/server/auth/session", () => ({
  requireSessionPage: async () => ({ user: { id: world.lucas.id } }),
  requireSession: () => { throw new Error("Directory rendering must not run a server action"); },
  requireFreshSession: () => { throw new Error("Directory rendering must not run a server action"); },
}));
vi.mock("@/server/actions/assets/bulk", () => ({ bulkRemoveEquipment: vi.fn() }));
vi.mock("@/server/actions/assets/trash", () => ({ permanentlyDeleteEquipment: vi.fn() }));
vi.mock("@/server/queries/settings/household", () => ({
  pageContext: () => ({ db: world.handle.db, nowMs: world.clock.now(), today: "2026-09-08",
    household: { batteryThresholdPct: 20, batteryStaleHours: 24 } }),
}));

let world: TestWorld;
let pathname: string;
let params: URLSearchParams;
beforeEach(() => { world = makeWorld("2026-09-08T10:00:00+03:00"); });
afterEach(() => world.close());

async function directory(query: Record<string, string | string[]> = {}) {
  pathname = "/equipment";
  params = new URLSearchParams();
  for (const [key, values] of Object.entries(query)) {
    for (const value of [values].flat()) params.append(key, value);
  }
  return renderToStaticMarkup(await EquipmentPage({ searchParams: Promise.resolve(query) }));
}

async function overview() {
  pathname = "/equipment/systems";
  params = new URLSearchParams();
  return renderToStaticMarkup(await SystemsPage());
}

it("offers one name-first action and a direct Manuals destination in a new household", async () => {
  const html = await directory();
  const links = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
  expect(links.filter(link => link.includes('href="/equipment/new"'))).toHaveLength(1);
  expect(links.filter(link => link.includes('href="/documents?category=manuals"'))).toEqual([
    expect.stringContaining(">Start with a manual</a>"),
  ]);
  for (const href of ["/home-assistant", "/equipment/systems", "/equipment?view=trash"]) {
    expect(links.filter(link => link.includes(`href="${href}"`))).toHaveLength(1);
  }
});

it("keeps historical equipment accessible through Trash when the active directory is empty", async () => {
  writeTx(world.handle.db, tx => tx.insert(asset).values({
    id: "original-pump", name: "Original pump", category: "appliance", status: "retired", removedOn: "2026-09-01",
    createdAtMs: world.clock.now(), updatedAtMs: world.clock.now(),
  }).run());
  const active = await directory();
  expect(active).toContain("No active equipment");
  expect(active).toContain('href="/equipment?view=trash"');
  expect(active).toContain('href="/documents?category=manuals"');
  expect(active).not.toContain('href="/equipment/original-pump"');
  const trash = await directory({ view: "trash" });
  expect(trash).toContain('href="/equipment/original-pump"');
  expect(trash).toContain("Original pump");
  expect(trash).not.toContain("Start with a manual");
  expect(await directory({ location: "removed-room" })).not.toContain("Start with a manual");
  expect(await directory({ view: "trash", system: "missing" })).not.toContain('href="/equipment/original-pump"');
  expect(await directory({ view: "trash", ungrouped: "1" })).not.toContain('href="/equipment/original-pump"');
});

it("highlights only Systems for its hub and only Equipment for individual records", () => {
  const active = (path: string) => MAIN_NAV.filter(item => sectionActive(item, path)).map(item => item.label);
  expect(NAV_GROUPS.find(group => group.label === "House")?.hrefs).toContain("/equipment/systems");
  expect(active("/equipment/systems")).toEqual(["Systems"]);
  expect(active("/equipment/pump")).toEqual(["Equipment"]);
});

it("filters the initial directory by one active system and fails closed on stale or malformed links", async () => {
  const stamp = { createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() };
  writeTx(world.handle.db, tx => {
    tx.insert(asset).values([
      { id: "pump", name: "Pump", category: "appliance", status: "installed", ...stamp },
      { id: "lamp", name: "Lamp", category: "appliance", status: "planned", ...stamp },
    ]).run();
    tx.insert(system).values([
      { id: "water", name: "Hot water", kind: "water", ...stamp },
      { id: "old", name: "Original water", kind: "water", status: "decommissioned", ...stamp },
    ]).run();
    tx.insert(systemAsset).values([
      { systemId: "water", assetId: "pump" },
      { systemId: "old", assetId: "lamp" },
    ]).run();
  });
  const scoped = await directory({ system: "water" });
  expect(scoped).toContain('href="/equipment/pump"');
  expect(scoped).not.toContain('href="/equipment/lamp"');
  expect(scoped).toContain('href="/equipment/systems?system=water"');
  expect(scoped).toContain("Clear system filter, Hot water");
  for (const key of ["", "old", "missing", "__all", "__ungrouped", ["water", "water"]]) {
    const invalid = await directory({ system: key });
    expect(invalid).toContain("Clear system filter, Unavailable system");
    expect(invalid).not.toMatch(/href="\/equipment\/(pump|lamp|systems\?system=)/);
    expect(invalid).not.toContain("Select 1 shown");
  }
  for (const value of ["", "0", "true", ["1", "1"]]) {
    expect(await directory({ ungrouped: value })).not.toMatch(/href="\/equipment\/(pump|lamp)"/);
  }
  for (const key of ["", "water", "old", ["water", "water"]]) {
    const invalid = await directory({ system: key, ungrouped: "1" });
    expect(invalid).toContain("Clear system filter, Unavailable system");
    expect(invalid).not.toMatch(/href="\/equipment\/(pump|lamp)"/);
  }
  expect(await directory({ ungrouped: "1", model: "missing" })).not.toContain('href="/equipment/lamp"');
  expect(await directory({ view: ["active", "trash"], ungrouped: "1" })).not.toContain('href="/equipment/lamp"');
});

it("links to current ungrouped equipment before setup and counts overlapping memberships once", async () => {
  const stamp = { createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() };
  writeTx(world.handle.db, tx => {
    tx.insert(asset).values([
      { id: "pump", name: "Pump", category: "appliance", status: "installed", ...stamp },
      { id: "lamp", name: "Lamp", category: "appliance", status: "planned", ...stamp },
      { id: "old", name: "Old pump", category: "appliance", status: "retired", removedOn: "2026-09-01", ...stamp },
    ]).run();
  });
  const first = await overview();
  expect(first).toContain("0 of 2 units in an active system");
  expect(first).toContain("see their open tasks together");
  expect(first).toContain('href="/equipment?ungrouped=1"');
  expect(first).toContain("Review 2 ungrouped units");
  expect(await directory({ ungrouped: "1" })).toContain("Select 2 shown");

  writeTx(world.handle.db, tx => {
    tx.insert(system).values([
      { id: "water", name: "Hot water", kind: "water", ...stamp },
      { id: "heat", name: "Heating", kind: "heating", ...stamp },
      { id: "lights", name: "Old lighting", kind: "electrical", status: "decommissioned", ...stamp },
    ]).run();
    tx.insert(systemAsset).values([
      { systemId: "water", assetId: "pump" },
      { systemId: "water", assetId: "old" },
      { systemId: "heat", assetId: "pump" },
      { systemId: "lights", assetId: "lamp" },
    ]).run();
  });
  const partial = await overview();
  expect(partial).toContain("1 of 2 units in an active system");
  expect(partial).toContain("Review 1 ungrouped unit");
  const remaining = await directory({ ungrouped: "1" });
  expect(remaining).toContain("Clear system filter, No active system");
  expect(remaining).toContain('href="/equipment/lamp"');
  expect(remaining).not.toMatch(/href="\/equipment\/(pump|old)"/);
  expect(remaining).toContain("Select 1 shown");

  writeTx(world.handle.db, tx => {
    tx.insert(systemAsset).values({ systemId: "heat", assetId: "lamp" }).run();
  });
  const complete = await overview();
  expect(complete).toContain("2 of 2 units in an active system");
  expect(complete).not.toContain('href="/equipment?ungrouped=1"');
  expect(await directory({ ungrouped: "1" })).toContain("No equipment matches these filters.");
});

it("shows only equipment checks within the selected system or ungrouped equipment", async () => {
  const stamp = { createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() };
  writeTx(world.handle.db, tx => {
    tx.insert(asset).values([
      { id: "pump", name: "Pump", category: "appliance", status: "installed", ...stamp },
      { id: "lamp", name: "Lamp", category: "appliance", status: "installed", ...stamp },
      { id: "fan", name: "Fan", category: "appliance", status: "installed", ...stamp },
    ]).run();
    tx.insert(system).values([
      { id: "water", name: "Hot water", kind: "water", ...stamp },
      { id: "air", name: "Ventilation", kind: "ventilation", ...stamp },
    ]).run();
    tx.insert(systemAsset).values([
      { systemId: "water", assetId: "pump" },
      { systemId: "air", assetId: "fan" },
    ]).run();
  });
  for (const assetId of ["pump", "lamp"]) makeOccurrence(world, { assetId, status: "due", dueDate: "2026-09-08" });
  expect(await directory()).toContain('aria-label="Due now, 2 units"');
  expect(await directory({ system: "water" })).toContain('aria-label="Due now, 1 unit"');
  expect(await directory({ ungrouped: "1" })).toContain('aria-label="Due now, 1 unit"');
  expect(await directory({ system: "air" })).not.toContain('aria-label="Due now,');
});
