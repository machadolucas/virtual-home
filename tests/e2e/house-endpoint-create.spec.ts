import { expect, test, type Page } from "@playwright/test";
import type { EndpointDto, EndpointWrite } from "@/features/projects/wire";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test.use({
  serviceWorkers: "block",
  launchOptions: { args: ["--disable-gpu", "--disable-webgl", "--disable-webgl2"] },
});
test.skip(({ browserName }) => browserName !== "chromium", "Chromium with WebGL disabled");

async function endpointFixture(page: Page) {
  const writes: EndpointWrite[] = [];
  const endpoints: EndpointDto[] = [];
  let refuseSave = false;
  let delayRemoval: Promise<void> | null = null;
  let deletes = 0;
  await page.route(url => url.pathname === "/api/house-model/fixture-house/endpoints", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { endpoints, stale: [] } });
    if (route.request().method() === "DELETE") {
      deletes++;
      await delayRemoval;
      return route.fulfill({ status: 204 });
    }
    const { endpoint } = route.request().postDataJSON() as { endpoint: EndpointWrite };
    writes.push(endpoint);
    if (refuseSave) {
      refuseSave = false;
      return route.fulfill({ status: 503, json: { error: "fixture_offline", hint: "Could not store this endpoint yet." } });
    }
    const stored: EndpointDto = {
      id: `endpoint-${endpoints.length + 1}`, name: endpoint.name, kind: endpoint.kind,
      position: endpoint.position ?? null, modelNodeId: endpoint.modelNodeId ?? null,
      assetId: endpoint.newAsset ? "fixture-new-unit" : endpoint.assetId ?? null,
      locationId: null, notes: null, needsReconciliation: false,
    };
    endpoints.push(stored);
    return route.fulfill({ json: { endpoint: stored } });
  });
  return {
    writes, failNextSave: () => { refuseSave = true; },
    holdRemoval: () => {
      let release!: () => void;
      delayRemoval = new Promise<void>(resolve => { release = resolve; });
      return release;
    },
    deletionCount: () => deletes,
  };
}

async function openForm(page: Page, isMobile: boolean, scoped = false) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "marja", { next: "/house" });
  if (isMobile) await page.getByRole("button", { name: "Browse / Add", exact: true }).press("Enter");
  if (scoped) {
    await page.getByRole("searchbox", { name: "Search the property" }).fill("Room A");
    await page.getByRole("list", { name: "House items" }).getByRole("button", { name: "Browse Room A", exact: true }).press("Enter");
  }
  await page.getByRole("button", { name: "Add", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Inlet or endpoint", exact: true }).press("Enter");
  return page.getByRole("form", { name: "New endpoint" });
}

test("record a room-only inlet or a measured point and retry a failed save with the same draft", async ({ page, isMobile }) => {
  const fixture = await endpointFixture(page);
  const form = await openForm(page, isMobile, true);
  const room = form.getByRole("combobox", { name: "Room", exact: true });
  const name = form.getByRole("textbox", { name: "Name", exact: true });
  const save = form.getByRole("button", { name: "Save endpoint", exact: true });
  await expect(room).toHaveText("Room A · Lower floor");
  await expect(form.getByRole("spinbutton")).toHaveCount(0);
  await name.fill("Fixture inlet");
  await save.press("Enter");
  await expect(form).toBeHidden();
  expect(fixture.writes).toHaveLength(1);
  expect(fixture.writes[0]).toMatchObject({ name: "Fixture inlet", kind: "terminal", position: null, modelNodeId: "r-l-a" });
  expect(fixture.writes[0]).not.toHaveProperty("newAsset");

  await page.getByRole("button", { name: "Add endpoint", exact: true }).press("Enter");
  await name.fill("Measured inlet");
  await room.press("Enter");
  await page.getByRole("option", { name: "Choose a room", exact: true }).click();
  await save.press("Enter");
  await expect(form.getByRole("alert")).toHaveText("Choose a room or add measured coordinates.");
  await form.getByRole("checkbox", { name: "Add measured coordinates" }).check();
  for (const axis of ["X", "Y", "Z"]) await expect(form.getByRole("spinbutton", { name: `${axis} (m)` })).toHaveValue("");
  await form.getByRole("spinbutton", { name: "X (m)" }).fill("0");
  await form.getByRole("spinbutton", { name: "Z (m)" }).fill("1.5");
  await save.press("Enter");
  await expect(form.getByRole("alert")).toContainText("Enter all three measured coordinates");
  expect(fixture.writes).toHaveLength(1);
  await form.getByRole("spinbutton", { name: "Y (m)" }).fill("2");
  await form.getByRole("combobox", { name: "Equipment", exact: true }).press("Enter");
  await page.getByRole("option", { name: "Create a unit for it", exact: true }).click();
  const unitName = form.getByRole("textbox", { name: "Unit name" });
  await expect(unitName).toHaveValue("Measured inlet");
  await name.fill("Balcony inlet");
  await expect(unitName).toHaveValue("Balcony inlet");
  fixture.failNextSave();
  await save.press("Enter");
  await expect(form.getByRole("alert")).toContainText("Could not store this endpoint yet.");
  await expect(name).toHaveValue("Balcony inlet");
  await expect(form.getByRole("spinbutton", { name: "X (m)" })).toHaveValue("0");
  await unitName.fill("Balcony air terminal");
  await save.press("Enter");
  await expect(form).toBeHidden();
  expect(fixture.writes).toHaveLength(3);
  const [initial, failed, retried] = fixture.writes;
  expect(failed).toMatchObject({ modelNodeId: null, position: [0, 2, 1.5], newAsset: { name: "Balcony inlet", category: "hvac" } });
  expect(retried).toMatchObject({ newAsset: { name: "Balcony air terminal" }, requestId: failed?.requestId });
  expect(failed?.requestId).toMatch(/^[a-f0-9-]{36}$/i);
  expect(failed?.requestId).not.toBe(initial?.requestId);
  await expect(page.getByRole("link", { name: "Add work for this unit" })).toHaveAttribute("href", "/tasks/new?equipment=fixture-new-unit");
});

test("choose another room and recover an equipment lookup without selecting an old result", async ({ page, isMobile }) => {
  const fixture = await endpointFixture(page);
  let attempts = 0;
  await page.route(url => url.pathname === "/api/search", async route => {
    const query = new URL(route.request().url()).searchParams.get("q");
    if (query === "pump" && ++attempts === 1) return route.fulfill({ status: 503 });
    const hit = query === "pump" ? { id: "fixture-pump", label: "Fixture pump" } : { id: "fixture-fan", label: "Fixture fan" };
    await route.fulfill({ json: { groups: [{ kind: "equipment", hasMore: false, hits: [{ ...hit, secondary: null }] }] } });
  });
  const form = await openForm(page, isMobile);
  await form.getByRole("textbox", { name: "Name", exact: true }).fill("Pump outlet");
  const room = form.getByRole("combobox", { name: "Room", exact: true });
  await room.press("Enter");
  await page.getByRole("option", { name: "Room B · Lower floor", exact: true }).click();
  await expect(room).toHaveText("Room B · Lower floor");
  await form.getByRole("combobox", { name: "Equipment", exact: true }).press("Enter");
  await page.getByRole("option", { name: "Link a unit that already exists", exact: true }).click();
  const search = form.getByRole("textbox", { name: "Search equipment" });
  const fan = form.getByRole("button", { name: "Fixture fan" });
  await search.fill("fan");
  await expect(fan).toBeVisible();
  await search.fill("pump");
  await expect(fan).toHaveCount(0);
  await form.getByRole("button", { name: "Retry search" }).press("Enter");
  await form.getByRole("button", { name: "Fixture pump" }).press("Enter");
  await form.getByRole("button", { name: "Save endpoint" }).press("Enter");
  await expect(form).toBeHidden();
  expect(fixture.writes[0]).toMatchObject({ assetId: "fixture-pump", position: null, modelNodeId: "r-l-b" });
  const finishRemoval = fixture.holdRemoval();
  try {
    await page.getByRole("button", { name: "Remove Pump outlet", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Remove endpoint", exact: true }).press("Enter");
    await expect(page.getByRole("button", { name: "Removing Pump outlet", exact: true })).toBeDisabled();
    await expect.poll(fixture.deletionCount).toBe(1);
  } finally { finishRemoval(); }
  await expect(page.getByRole("button", { name: "Removing Pump outlet" })).toHaveCount(0);
});
