import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EquipmentPage from "@/app/(app)/equipment/page";
import { writeTx } from "@/db/client";
import { asset, system, systemAsset } from "@/db/schema";
import { MAIN_NAV, NAV_GROUPS, sectionActive } from "@/ui/shell/nav";
import { makeWorld, type TestWorld } from "../../domain/fixtures";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/equipment", useRouter: () => ({}), useSearchParams: () => params,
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
let params: URLSearchParams;
beforeEach(() => { world = makeWorld("2026-09-08T10:00:00+03:00"); });
afterEach(() => world.close());

async function directory(query: Record<string, string | string[]> = {}) {
  params = new URLSearchParams();
  for (const [key, values] of Object.entries(query)) {
    for (const value of [values].flat()) params.append(key, value);
  }
  return renderToStaticMarkup(await EquipmentPage({ searchParams: Promise.resolve(query) }));
}

it("offers one name-first action and a direct Manuals destination in a new household", async () => {
  const html = await directory();
  const links = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
  expect(links.filter(link => link.includes('href="/equipment/new"'))).toHaveLength(1);
  expect(links.filter(link => link.includes('href="/documents?category=manuals"'))).toEqual([
    expect.stringContaining(">Start with a manual</a>"),
  ]);
  for (const href of ["/settings/home-assistant#device-import", "/equipment/systems", "/equipment?view=trash"]) {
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
});
