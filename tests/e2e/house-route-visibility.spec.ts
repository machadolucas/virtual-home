import { expect, test } from "@playwright/test";
import type { Route } from "@/house/model/types";
import { login, nextClientIp } from "./fixtures";
import { closeViewSettings, disableServiceWorkerRegistration, openViewSection } from "./helpers/house";

const duct: Route = {
  id: "fixture-visibility-duct",
  modelId: "fixture-house",
  name: "Synthetic supply duct",
  kind: "duct",
  system: "ventilation",
  points: [[1, 0.4, 1], [2, 0.4, 1]],
  pointPlaces: [{ floorId: "f-lower", roomId: "r-l-a" }, { floorId: "f-lower", roomId: "r-l-a" }],
  segments: [{ floorId: "f-lower", roomId: "r-l-a" }],
  certainty: "measured",
  lifecycle: "installed",
  flowState: "active",
  endpoints: [],
  photoIds: [],
};

const pipe: Route = {
  ...duct,
  id: "fixture-visibility-pipe",
  name: "Synthetic water pipe",
  kind: "pipe",
  system: "water",
};

const removed: Route = {
  ...pipe,
  id: "fixture-former-copper",
  name: "Synthetic former copper pipe",
  lifecycle: "removed",
  flowState: "unknown",
  removedAt: "2020-01-01",
};

test("the desktop route inspector can restore eligible view switches with no renderer", async ({ page, browserName }, info) => {
  test.skip(browserName !== "chromium" || info.project.name.includes("phone"), "desktop Chromium");
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, attributes?: unknown) {
      if (type === "webgl" || type === "webgl2" || type === "experimental-webgl") return null;
      return Reflect.apply(getContext, this, [type, attributes]);
    } as typeof getContext;
  });
  const writes: string[] = [];
  await page.route("**/api/house-model/fixture-house/routes**", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { routes: [duct, pipe, removed], stale: [], partialFields: [] } });
    } else {
      writes.push(route.request().method());
      await route.abort();
    }
  });
  await login(page, "lucas", { next: "/house" });
  expect(await page.evaluate(() => document.createElement("canvas").getContext("webgl2") === null)).toBe(true);

  await openViewSection(page, "Visibility");
  const master = page.getByRole("checkbox", { name: "Show all infrastructure", exact: true });
  const ducts = page.getByRole("switch", { name: "Ducts", exact: true });
  const pipes = page.getByRole("switch", { name: "Pipes", exact: true });
  const activeOnly = page.getByRole("switch", { name: "Active pipes and ducts only", exact: true });
  const ventilation = page.getByRole("checkbox", { name: "Ventilation", exact: true });
  const water = page.getByRole("checkbox", { name: "Water", exact: true });
  await expect(ventilation).toBeChecked();
  await expect(master).toBeChecked();
  await pipes.click();
  await expect(master).toHaveAttribute("aria-checked", "mixed");
  await master.click();
  await expect(master).toBeChecked();
  await expect(pipes).toBeChecked();
  await activeOnly.click();
  await ventilation.uncheck();
  await water.uncheck();
  await master.click();
  await expect(master).not.toBeChecked();
  await expect(ducts).not.toBeChecked();
  await expect(pipes).not.toBeChecked();
  await closeViewSettings(page);

  const search = page.getByRole("searchbox", { name: "Search the property", exact: true });
  const browse = page.getByRole("list", { name: "House items", exact: true });
  const visibility = page.getByRole("region", { name: "Route visibility", exact: true });
  const status = visibility.getByRole("status");
  const show = visibility.getByRole("button", { name: "Show route in this view", exact: true });
  await search.fill(duct.name);
  await browse.getByRole("button", { name: new RegExp(`^${duct.name}`) }).click();
  await expect(status).toHaveText("Hidden in this view");
  await expect(visibility.getByText("Show all infrastructure is off.", { exact: true })).toBeVisible();
  for (const setting of ["Ducts", "Ventilation"]) {
    await expect(visibility.getByText(`The ${setting} switch is off.`, { exact: true })).toBeVisible();
  }
  await show.press("Enter");
  await expect(status).toHaveText("Included in this view");
  await expect(status).toBeFocused();
  await expect(show).toHaveCount(0);
  await openViewSection(page, "Visibility");
  await expect(master).toHaveAttribute("aria-checked", "mixed");
  for (const enabled of [ducts, ventilation, activeOnly]) await expect(enabled).toBeChecked();
  for (const disabled of [pipes, water]) await expect(disabled).not.toBeChecked();
  await closeViewSettings(page);

  await search.fill(removed.name);
  await browse.getByRole("button", { name: new RegExp(`^${removed.name}`) }).click();
  await expect(status).toHaveText("Hidden in this view");
  await expect(visibility.getByText("Active pipes and ducts only excludes this route.", { exact: true })).toBeVisible();
  await expect(visibility.getByText("Removed routes are excluded from the current view.", { exact: true })).toBeVisible();
  await expect(show).toHaveCount(0);
  expect(writes).toEqual([]);
});
