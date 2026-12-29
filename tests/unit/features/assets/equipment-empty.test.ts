import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EquipmentPage from "@/app/(app)/equipment/page";
import { writeTx } from "@/db/client";
import { asset } from "@/db/schema";
import { makeWorld, type TestWorld } from "../../domain/fixtures";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ usePathname: () => "/equipment", useRouter: () => ({}) }));
vi.mock("@/server/auth/session", () => ({
  requireSessionPage: async () => ({ user: { id: world.lucas.id } }),
  requireSession: () => { throw new Error("Directory rendering must not run a server action"); },
  requireFreshSession: () => { throw new Error("Directory rendering must not run a server action"); },
}));
vi.mock("@/server/actions/assets/bulk", () => ({ bulkRemoveEquipment: vi.fn() }));
vi.mock("@/server/actions/assets/trash", () => ({ permanentlyDeleteEquipment: vi.fn() }));
vi.mock("@/server/queries/settings/household", () => ({
  pageContext: () => ({ db: world.handle.db, nowMs: world.clock.now(), household: { batteryThresholdPct: 20, batteryStaleHours: 24 } }),
}));

let world: TestWorld;
beforeEach(() => { world = makeWorld("2026-09-08T10:00:00+03:00"); });
afterEach(() => world.close());

async function directory(query: Record<string, string> = {}) {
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
});
