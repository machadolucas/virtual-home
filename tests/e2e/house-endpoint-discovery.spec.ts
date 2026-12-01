import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";
import type { EndpointDto } from "@/features/projects/wire";
import type { RouteSave } from "@/house/store/dataApi";

test.use({
  serviceWorkers: "block",
  launchOptions: { args: ["--disable-gpu", "--disable-webgl", "--disable-webgl2"] },
});
test.skip(({ browserName }) => browserName !== "chromium", "Chromium with WebGL disabled");

const plenum: EndpointDto = {
  id: "fixture-plenum", name: "Plénum manifold", kind: "junction", modelNodeId: "r-l-a",
  assetId: null, locationId: null, position: null, notes: null, needsReconciliation: false,
};
const orphan: EndpointDto = { ...plenum, id: "fixture-isolated", name: "Isolated vent", modelNodeId: "r-l-b" };
const stale: EndpointDto = { ...plenum, id: "fixture-stale", name: "Former vent", modelNodeId: "old-room", needsReconciliation: true };
function duct(id: string, name: string, fromEndpointId: string | null, toEndpointId: string | null): RouteSave {
  return {
    id, modelId: "fixture-house", name, kind: "duct", system: "ventilation", points: [[1, 0.4, 1], [2, 0.4, 1]],
    segments: [{ floorId: "f-lower", roomId: "r-l-a" }], certainty: "measured", lifecycle: "installed",
    flowState: "active", endpoints: [], photoIds: [], fromEndpointId, toEndpointId,
  };
}
const branches = [
  duct("fixture-east", "East branch", plenum.id, null),
  duct("fixture-west", "West branch", null, plenum.id),
  duct("fixture-loop", "Return loop", plenum.id, plenum.id),
  { ...duct("fixture-old", "Old branch", plenum.id, stale.id), lifecycle: "removed" as const },
  duct("fixture-unlinked", "Coincident duct", "deleted-endpoint", null),
];

test("find an endpoint and choose any recorded run or its unit from House", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "marja", { next: "/today" });
  const units = await page.request.get("/api/search?kind=equipment&q=Eave%20spot");
  expect(units.ok()).toBe(true);
  const { groups } = await units.json() as { groups: Array<{ hits: Array<{ id: string; label: string }> }> };
  const unitId = groups.flatMap(group => group.hits).find(hit => hit.label === "Eave spot")?.id;
  expect(unitId).toBeTruthy();
  const writes: string[] = [];
  await page.route(url => /^\/api\/house-model\/fixture-house\/(endpoints|routes)$/.test(url.pathname), async route => {
    if (route.request().method() !== "GET") {
      writes.push(route.request().method());
      return route.abort();
    }
    const url = new URL(route.request().url());
    const json = url.pathname.endsWith("/endpoints")
      ? { endpoints: [{ ...plenum, assetId: unitId }, orphan, stale], stale: [stale.id] }
      : { routes: branches, stale: [], partialFields: [] };
    await route.fulfill({ json });
  });
  await page.goto("/house");
  const browseButton = page.getByRole("button", { name: "Browse / Add", exact: true });
  const phoneDetails = page.getByRole("dialog", { name: "Selected item", exact: true });
  const enterBrowse = async () => {
    if (isMobile) {
      if (await phoneDetails.isVisible()) await phoneDetails.getByRole("button", { name: "Close", exact: true }).press("Enter");
      await browseButton.press("Enter");
    }
  };
  await enterBrowse();
  const search = page.getByRole("searchbox", { name: "Search the property" });
  const houseItems = page.getByRole("list", { name: "House items" });
  const chips = page.getByRole("group", { name: "Browse category" });
  const results = page.getByRole("list", { name: "Infrastructure endpoints", exact: true });
  const runs = results.getByRole("list", { name: "Connected runs for Plénum manifold" });
  const scope = page.getByRole("navigation", { name: "House location" });
  const details = page.getByRole("region", { name: "Selected item details", exact: true });
  await search.fill("Room B");
  await houseItems.getByRole("button", { name: "Browse Room B", exact: true }).press("Enter");
  await chips.getByRole("button", { name: "Infrastructure", exact: true }).press("Enter");
  await expect(results.getByRole("heading", { name: orphan.name })).toBeVisible();
  await expect(results.getByText("No connected runs recorded.")).toBeVisible();
  await expect(results.getByRole("heading", { name: plenum.name })).toHaveCount(0);

  await search.fill("manifold plenum");
  await expect(chips.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(runs.getByRole("button")).toHaveCount(4);
  await expect(results.getByRole("button", { name: /^Remove\b/i })).toHaveCount(0);
  await chips.getByRole("button", { name: "Equipment", exact: true }).press("Enter");
  await expect(results).toHaveCount(0);
  await chips.getByRole("button", { name: "Infrastructure", exact: true }).press("Enter");
  await expect(runs.getByRole("button", { name: /Coincident/ })).toHaveCount(0);

  const unit = results.getByRole("link", { name: "Open unit for Plénum manifold" });
  await unit.press("Enter");
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(record.getByRole("heading", { name: "Eave spot", exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(search).toHaveValue("manifold plenum");
  await expect(scope).toContainText("Room B");

  for (const run of branches.slice(0, 4)) {
    await runs.getByRole("button", { name: new RegExp(`^${run.name}`) }).press("Enter");
    await expect(details.getByRole("heading", { name: run.name, exact: true })).toBeVisible();
    await expect(page).toHaveURL(url => url.searchParams.get("sel") === `route:${run.id}`);
    await enterBrowse();
    await expect(search).toHaveValue("manifold plenum");
  }

  await runs.getByRole("button", { name: "West branch", exact: true }).press("Enter");
  await details.getByRole("button", { name: "Edit path", exact: true }).press("Enter");
  await expect(details.getByRole("heading", { name: "Route path — West branch" })).toBeVisible();
  await enterBrowse();
  const east = runs.getByRole("button", { name: "East branch", exact: true });
  const switchEdit = page.getByRole("dialog", { name: "Save your current edit?" });
  await east.press("Enter");
  await switchEdit.getByRole("button", { name: "Keep editing", exact: true }).press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("sel") === "route:fixture-west");
  await east.press("Enter");
  await switchEdit.getByRole("button", { name: "Discard", exact: true }).press("Enter");
  await expect(details.getByRole("heading", { name: "East branch", exact: true })).toBeVisible();
  await enterBrowse();

  await search.fill("Former vent");
  await expect(results.getByText("Junction · Location needs review", { exact: true })).toBeVisible();
  await expect(results.getByRole("button", { name: "Old branch · removed" })).toBeVisible();
  await page.getByRole("button", { name: "Clear property search" }).press("Enter");
  await expect(scope).toContainText("Room B");
  await expect(results.getByRole("heading", { name: orphan.name })).toBeVisible();

  await page.getByRole("button", { name: "Add or manage endpoints" }).press("Enter");
  await page.getByRole("button", { name: "Remove Isolated vent", exact: true }).press("Enter");
  await expect(page.getByText("Remove Isolated vent? Its runs will lose this endpoint link.")).toBeVisible();
  await page.getByRole("button", { name: "Keep endpoint", exact: true }).press("Enter");
  expect(writes).toEqual([]);
});
