import { expect, test } from "@playwright/test";
import type { Route } from "@/house/model/types";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test.use({
  serviceWorkers: "block",
  launchOptions: { args: ["--disable-gpu", "--disable-webgl", "--disable-webgl2"] },
});
test.skip(({ browserName }) => browserName !== "chromium", "Chromium with WebGL disabled");

test("retry an incomplete route search even when no endpoint matches", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "marja", { next: "/today" });
  const riser: Route = {
    id: "fixture-reading-riser", modelId: "fixture-house", name: "Synthetic reading riser", system: "water", kind: "pipe",
    points: [[1, 0, 1], [1, 2, 1]], segments: [{ floorId: "f-lower", roomId: "r-l-a" }],
    certainty: "observed", lifecycle: "installed", endpoints: [], photoIds: [],
  };
  let fail!: () => void;
  let succeed!: () => void;
  const first = new Promise<void>(resolve => { fail = resolve; });
  const second = new Promise<void>(resolve => { succeed = resolve; });
  let attempts = 0;
  await page.route("**/api/house-model/fixture-house/routes", async route => {
    attempts++;
    if (attempts === 1) {
      await first;
      return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
    }
    await second;
    return route.fulfill({ json: { routes: [riser], stale: [], partialFields: [] } });
  });
  await page.route("**/api/house-model/fixture-house/endpoints", route => route.fulfill({ json: { endpoints: [{
    id: "fixture-splice", name: "Synthetic splice", kind: "junction", modelNodeId: null,
    locationId: null, assetId: null, position: null, notes: null, needsReconciliation: false,
  }] } }));
  try {
    await page.goto("/house", { waitUntil: "domcontentloaded" });
    if (isMobile) await page.getByRole("button", { name: "Browse / Add", exact: true }).press("Enter");
    const search = page.getByRole("searchbox", { name: "Search the property" });
    const chips = page.getByRole("group", { name: "Browse category" });
    const summary = page.getByRole("status").filter({ hasText: /Results incomplete|match(es)? (so far|across the property)/ });
    const empty = page.getByText("No matching items. Try another name or location.", { exact: true });
    const retry = page.getByRole("button", { name: "Retry runs", exact: true });
    await search.fill(riser.name);
    await expect(summary).toContainText("Loading routes");
    await expect(empty).toBeHidden();
    await chips.getByRole("button", { name: "Infrastructure", exact: true }).press("Enter");
    fail();
    await expect(retry).toBeVisible();
    await expect(summary).toHaveText("Results incomplete");
    await expect(empty).toBeHidden();

    await search.fill("Synthetic splice");
    await expect(summary).toHaveText("1 match so far");
    await expect(page.getByRole("heading", { name: "Synthetic splice" })).toBeVisible();
    await expect(page.getByText("No connected runs recorded.", { exact: true })).toBeHidden();
    await expect(retry).toHaveCount(1);

    await chips.getByRole("button", { name: "Furniture", exact: true }).press("Enter");
    await expect(summary).toHaveText("0 matches across the property");
    await expect(empty).toBeVisible();
    await expect(retry).toBeHidden();

    await chips.getByRole("button", { name: "Infrastructure", exact: true }).press("Enter");
    await search.fill(riser.name);
    await expect(page.getByRole("list", { name: "Infrastructure endpoints" })).toHaveCount(0);
    await retry.press("Enter");
    await expect(summary).toBeFocused();
    await expect(summary).toContainText("Loading routes");
    await expect(empty).toBeHidden();
    succeed();
    await expect(summary).toHaveText("1 match across the property");
    await expect(search).toHaveValue(riser.name);
    await expect(page.getByRole("list", { name: "House items" }).getByRole("button", { name: /^Synthetic reading riser / })).toBeVisible();
    expect(attempts).toBe(2);
  } finally {
    fail();
    succeed();
  }
});
