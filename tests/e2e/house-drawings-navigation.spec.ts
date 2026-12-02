import { expect, test } from "@playwright/test";
import type { Route } from "@/house/model/types";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test.use({
  serviceWorkers: "block",
  launchOptions: { args: ["--disable-gpu", "--disable-webgl", "--disable-webgl2"] },
});
test.skip(({ browserName }) => browserName !== "chromium", "Chromium with WebGL disabled");

test.beforeEach(async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
});

test("open house drawings from the property, protect a route edit and return to Browse", async ({ page, isMobile }) => {
  const run: Route = {
    id: "fixture-drawings-pipe", modelId: "fixture-house", name: "Synthetic drawing pipe", system: "water", kind: "pipe",
    points: [[1, 0, 1], [1, 2, 1]], segments: [{ floorId: "f-lower", roomId: "r-l-a" }],
    certainty: "observed", lifecycle: "installed", endpoints: [], photoIds: [],
  };
  const writes: string[] = [];
  await page.route("**/api/house-model/fixture-house/routes", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { routes: [run], stale: [], partialFields: [] } });
    writes.push(route.request().method());
    return route.fulfill({ status: 503, json: { error: "fixture_route_unavailable" } });
  });
  await login(page, "marja", { next: "/house" });
  await expect(page.getByText("The 3D view could not start.", { exact: true })).toBeVisible();
  const browse = page.getByRole("button", { name: "Browse / Add", exact: true });
  const inspector = page.getByRole("dialog", { name: "Selected item", exact: true });
  const drawings = page.getByRole("link", { name: "House drawings and documents", exact: true });
  if (isMobile) await browse.press("Enter");
  await expect(drawings).toHaveAttribute("href", "/documents?category=house");
  await page.getByRole("button", { name: "Browse Fixture house", exact: true }).press("Enter");
  await expect(drawings).toBeHidden();
  await page.getByRole("navigation", { name: "House location" }).getByRole("button", { name: "Property", exact: true }).press("Enter");
  const infrastructure = page.getByRole("group", { name: "Browse category" }).getByRole("button", { name: "Infrastructure", exact: true });
  await infrastructure.press("Enter");
  const pipe = page.getByRole("list", { name: "House items" }).getByRole("button", { name: /^Synthetic drawing pipe / });
  await pipe.press("Enter");
  await page.getByRole("button", { name: "Edit path", exact: true }).press("Enter");
  const point = page.getByRole("textbox", { name: "Point 1 x in metres" });
  await point.fill("1.75");
  async function returnToBrowse() {
    if (!isMobile) return;
    await inspector.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await browse.press("Enter");
  }
  await returnToBrowse();
  await expect.poll(() => new URL(page.url()).searchParams.get("sel")).toBe("route:" + run.id);
  const houseUrl = page.url();
  const prompt = page.getByRole("dialog", { name: "Save your current edit?" });
  await drawings.press("Enter");
  await prompt.getByRole("button", { name: "Keep editing", exact: true }).press("Enter");
  await expect(prompt).toBeHidden();
  await expect(page).toHaveURL(houseUrl);
  if (isMobile) {
    await page.getByRole("dialog", { name: "Browse and add" }).getByRole("button", { name: "Close", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Details", exact: true }).press("Enter");
  }
  await expect(point).toHaveValue("1.75");
  expect(writes).toEqual([]);
  await returnToBrowse();
  await drawings.press("Enter");
  await prompt.getByRole("button", { name: "Discard", exact: true }).press("Enter");
  await expect(page.getByRole("navigation", { name: "Document categories" }).getByRole("link", { name: "House documents", exact: true })).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(page).toHaveURL(houseUrl);
  await expect(drawings).toBeVisible();
  await expect(infrastructure).toHaveAttribute("aria-pressed", "true");
  await expect(pipe).toHaveAttribute("aria-pressed", "true");
  expect(writes).toEqual([]);
});

test("house drawings stay available to a member when the synthetic model cannot load", async ({ page }) => {
  await page.route("**/api/house-model/fixture-house/manifest?*", route => route.fulfill({ status: 503 }));
  await login(page, "marja", { next: "/house" });
  await expect(page.getByRole("heading", { name: "The house model needs attention" })).toBeVisible();
  await page.getByRole("link", { name: "House drawings and documents" }).press("Enter");
  await expect(page).toHaveURL(/\/documents\?category=house$/);
  await expect(page.getByRole("navigation", { name: "Document categories" }).getByRole("link", { name: "House documents" })).toHaveAttribute("aria-current", "page");
});
