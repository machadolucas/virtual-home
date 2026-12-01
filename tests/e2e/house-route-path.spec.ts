import { expect, test } from "@playwright/test";
import type { EndpointDto } from "@/features/projects/wire";
import type { Route } from "@/house/model/types";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("follow a saved route between rooms without edits and keep removal confirmation on its original route", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  const lower = { floorId: "f-lower", roomId: "r-l-a" };
  const upper = { floorId: "f-upper", roomId: "r-u-a" };
  const pointPlaces = [lower, lower, { floorId: "f-lower", roomId: null }, { floorId: null, roomId: null }, lower, upper];
  const run: Route = {
    id: "fixture-path-riser", modelId: "fixture-house", name: "Synthetic supply riser",
    kind: "pipe", system: "water", certainty: "observed", isEstimated: true,
    lifecycle: "installed", flowDirection: "reverse", flowBasis: "declared",
    points: [[1, 0, 1], [1, 0.3, 1], [2, 0.3, 1], [3, 0.3, 1], [2, 0.5, 1], [2, 3, 1]],
    pointPlaces, segments: pointPlaces.slice(0, -1), endpoints: [], photoIds: [],
    fromEndpointId: "fixture-tap", toEndpointId: "fixture-manifold",
  };
  const other = { ...run, id: "fixture-path-spare", name: "Synthetic capped riser", flowDirection: "unknown",
    flowBasis: "unknown", fromEndpointId: null, toEndpointId: null };
  const writes: string[] = [];
  let endpointReads = 0;
  await page.route("**/api/house-model/fixture-house/routes", route => {
    if (route.request().method() !== "GET") {
      writes.push(route.request().method());
      return route.fulfill({ status: 405 });
    }
    return route.fulfill({ json: { routes: [run, other], stale: [], partialFields: [] } });
  });
  await page.route("**/api/house-model/fixture-house/routes/**", route => {
    writes.push(route.request().method());
    return route.fulfill({ status: 405 });
  });
  await page.route("**/api/house-model/fixture-house/labels", route => route.fulfill({ json: {
    names: { "r-l-a": "Workshop" }, visibility: {}, customNames: {}, customVisibility: {},
  } }));
  await page.route("**/api/house-model/fixture-house/endpoints", route => {
    endpointReads++;
    if (endpointReads === 1) return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
    const records: Pick<EndpointDto, "id" | "name" | "kind">[] = [
      { id: "fixture-tap", name: "Workshop tap", kind: "terminal" },
      { id: "fixture-manifold", name: "Loft manifold", kind: "junction" },
      { id: "fixture-unlinked", name: "Nearby valve", kind: "shutoff" },
    ];
    const endpoints: EndpointDto[] = records.map(endpoint => ({
      ...endpoint, locationId: null, assetId: null, modelNodeId: null, position: null, notes: null, needsReconciliation: false,
    }));
    return route.fulfill({ json: { endpoints } });
  });
  await login(page, "lucas", { next: "/house" });

  async function selectRoute(name: string) {
    if (isMobile) await page.getByRole("button", { name: "Browse / Add", exact: true }).press("Enter");
    await page.getByRole("searchbox", { name: "Search the property" }).fill(name);
    await page.getByRole("list", { name: "House items" }).getByRole("button", { name: new RegExp(`^${name} `) }).press("Enter");
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  }
  await selectRoute(run.name);
  const path = page.getByRole("region", { name: "Recorded path" });
  await expect(path.getByRole("list", { name: "Places in recorded order" })).toBeHidden();
  await path.locator("summary").filter({ hasText: "All 5 places" }).press("Enter");
  await expect(path.getByRole("listitem")).toHaveText([
    "Workshop · Lower floor", "Lower floor · Room not recorded", "Location not recorded", "Workshop · Lower floor", "Upper room · Upper floor",
  ]);
  await expect(path.getByText("Estimated path", { exact: true })).toBeVisible();
  await expect(page.getByText("Last to first point (declared)", { exact: true })).toBeVisible();
  await path.getByRole("button", { name: "Retry endpoint names" }).press("Enter");
  await expect(path.locator("dd")).toHaveText(["Workshop tap", "Loft manifold"]);
  await expect(path).not.toContainText("Nearby valve");

  await page.getByRole("button", { name: "Mark removed", exact: true }).press("Enter");
  const confirm = page.getByText(/^Mark this run as removed\?/);
  await expect(confirm).toBeVisible();
  if (isMobile) await page.getByRole("dialog", { name: "Selected item" }).getByRole("button", { name: "Close", exact: true }).press("Enter");
  await selectRoute(other.name);
  await expect(path.getByText("No endpoints linked.", { exact: true })).toBeVisible();
  await expect(path).not.toContainText("Workshop tap");
  await expect(confirm).toBeHidden();
  await expect(page.getByRole("button", { name: "Keep", exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: "Edit path", exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});
