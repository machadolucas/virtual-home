import { expect, test } from "@playwright/test";
import { haFixtureKey, login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("the equipment card accepts a slow controls read and recovers after a failed refresh", async ({ page }) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const first = Promise.withResolvers<void>();
  let reads = 0;
  let available = true;
  const fixture = { connected: true, entities: [{ registryId: "fixture-switch", entityId: "switch.fixture",
    name: "Fixture switch", available: true, state: "off", capabilities: { brightness: false, colorTemperature: false, color: false } }] };
  await page.route("**/api/equipment/*/controls", async route => {
    expect(route.request().method()).toBe("GET");
    if (++reads === 1) await first.promise;
    await route.fulfill(available ? { json: fixture } : { status: 503, json: { error: "ha_disconnected" } });
  });
  await login(page, "lucas", { next: "/equipment" });
  await page.getByRole("link", { name: /^Yard lamp/ }).click();
  await page.getByRole("tab", { name: "Connections" }).click();
  const panel = page.getByRole("region", { name: "Home Assistant controls" });
  const refresh = panel.getByRole("button", { name: "Refresh device controls" });
  const device = panel.getByRole("switch", { name: "Fixture switch" });
  try {
    await expect.poll(() => reads).toBe(1);
    // Keep the first read outstanding through an entire real five-second polling interval.
    await page.waitForTimeout(5400);
    expect(reads).toBe(1);
  } finally { first.resolve(); }
  await expect(device).toBeEnabled();
  available = false;
  await refresh.click();
  await expect(device).toBeDisabled();
  await expect(panel.getByRole("alert")).toContainText("disconnected");
  available = true;
  await refresh.click();
  await expect(device).toBeEnabled();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("bulk import readings, link primary, and remove equipment for reimport", async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const viewport = haFixtureKey(testInfo.project.name);
  const name = `E2E ${viewport} motion`;
  const temperature = `sensor.e2e_${viewport}_temperature`;
  const battery = `sensor.e2e_${viewport}_battery`;
  const disabledSignal = `sensor.e2e_${viewport}_signal`;
  const occupancy = `binary_sensor.e2e_${viewport}_occupancy`;
  await login(page, "lucas", { next: "/settings/home-assistant" });
  await page.getByRole("checkbox", { name: `Select ${name} for bulk import`, exact: true }).check();
  await page.locator("summary").filter({ hasText: "Device filters" }).click();
  await page.getByText("Choose readings or controls", { exact: true }).click();
  await expect(page.getByRole("combobox", { name: `Role for ${battery}`, exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: `Role for ${disabledSignal}`, exact: true })).toHaveCount(0);
  const humidityRole = page.getByRole("combobox", { name: `Role for sensor.e2e_${viewport}_humidity`, exact: true });
  await expect(humidityRole.locator("xpath=ancestor::li[1]").getByText("Unavailable", { exact: true })).toBeVisible();
  await page.getByRole("switch", { name: "Show disabled and hidden things", exact: true }).click();
  const disabledRole = page.getByRole("combobox", { name: `Role for ${disabledSignal}`, exact: true });
  await expect(disabledRole.locator("xpath=ancestor::li[1]").getByText("Disabled", { exact: true })).toBeVisible();
  await page.getByRole("switch", { name: "Show disabled and hidden things", exact: true }).click();
  await expect(disabledRole).toHaveCount(0);
  await page.getByRole("combobox", { name: `Role for ${temperature}`, exact: true }).click();
  const popup = page.locator("[data-vh-select-popup]");
  const popupBox = (await popup.boundingBox())!;
  expect(popupBox.width).toBeGreaterThanOrEqual(320);
  expect(popupBox.x).toBeGreaterThanOrEqual(0);
  expect(popupBox.x + popupBox.width).toBeLessThanOrEqual((await page.evaluate(() => innerWidth)) + 1);
  await page.getByRole("option", { name: /^Status \/ reading/ }).click();
  await page.getByRole("button", { name: "Review 1", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review equipment" });
  await expect(review).toContainText(temperature);
  await expect(review).not.toContainText(disabledSignal);
  await review.getByRole("button", { name: "Import 1", exact: true }).click();
  await expect(page.getByText(`Already ${name}`, { exact: true })).toBeVisible();
  await page.getByRole("switch", { name: "Hide already imported", exact: true }).check();
  await expect(page.getByText(`Already ${name}`, { exact: true })).toHaveCount(0);
  await page.getByRole("switch", { name: "Hide already imported", exact: true }).uncheck();
  await expect(page.getByText(`Already ${name}`, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: `Link more to ${name}`, exact: true }).click();
  const more = page.getByRole("dialog", { name, exact: true });
  await expect(more.getByText(/Whole device already linked/)).toBeVisible();
  await expect(more.getByRole("combobox", { name: `Role for ${temperature}`, exact: true })).toHaveCount(0);
  await expect(more.getByRole("combobox", { name: `Role for ${battery}`, exact: true })).toBeVisible();
  await expect(more.getByRole("button", { name: "Link it", exact: true })).toBeDisabled();
  await more.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(more).toBeHidden();
  await testInfo.attach("ha-import-aligned-rows.png", { body: await page.screenshot(), contentType: "image/png" });
  await page.goto("/equipment");
  await expect(page.getByRole("link", { name: "Import from Home Assistant", exact: true })).toBeVisible();
  await page.getByRole("link", { name: new RegExp(name) }).click();
  await expect(page).toHaveURL(/\/equipment\/[^/?]+$/);
  // Home Assistant links live on the record's Connections tab; the record opens on Overview.
  const connectionsTab = page.getByRole("tab", { name: "Connections", exact: true });
  const overview = page.getByRole("tabpanel", { name: "Overview", exact: true });
  await overview.getByRole("button", { name: "Home Assistant", exact: true }).press("Enter");
  await expect(connectionsTab).toBeFocused();
  await expect(page.getByText(temperature, { exact: true })).toBeVisible();
  const equipmentUrl = page.url();
  await page.getByRole("button", { name: "Link an entity", exact: true }).click();
  // The record itself is an "Equipment" dialog now, so the link dialog is named explicitly.
  const linkDialog = page.getByRole("dialog", { name: "Link a Home Assistant entity", exact: true });
  const optionSearch = linkDialog.getByRole("searchbox", { name: "Search Home Assistant", exact: true });
  await expect(optionSearch).toBeFocused();
  await optionSearch.fill("battery");
  await expect(linkDialog.getByRole("button", { name: new RegExp(battery) })).toBeVisible();
  await optionSearch.fill("");
  const choices = linkDialog.getByRole("list", { name: "Home Assistant entities" });
  await expect(choices.getByRole("button").first()).toContainText("Same device");
  await expect(choices.getByRole("button", { name: new RegExp(disabledSignal) })).toHaveCount(0);
  await choices.getByRole("button", { name: new RegExp(occupancy) }).click();
  const roleOptions = linkDialog.locator("summary");
  await expect(roleOptions).toHaveText("Role and note · Status / reading");
  await roleOptions.press("Enter");
  await page.keyboard.press("Tab");
  const role = linkDialog.getByRole("combobox", { name: "What it is for" });
  await expect(role).toBeFocused();
  await expect(role).toHaveValue("status");
  await role.selectOption({ label: "Primary" });
  await expect(role).toHaveValue("primary");
  await expect(linkDialog.getByText(/takes over from a whole-device primary link/)).toBeVisible();
  await linkDialog.getByRole("button", { name: "Link it", exact: true }).click();
  await expect(linkDialog).toBeHidden();
  await page.reload();
  await connectionsTab.click();
  await expect(page.getByRole("region", { name: "Device readings" }).getByTitle(occupancy)).toContainText("occupancy");
  await expect(page.getByText(occupancy, { exact: true })).toBeVisible();
  await expect(page.getByText("Primary", { exact: true })).toBeVisible();

  await page.goto("/equipment");
  const sections = page.getByRole("navigation", { name: "Sections", exact: true }).filter({ visible: true });
  if (testInfo.project.use.isMobile) {
    // The phone tab bar keeps four destinations and moves the rest behind "More sections".
    for (const label of ["Equipment", "Shopping list"]) {
      await expect(sections.getByRole("link", { name: label, exact: true })).toBeAttached();
    }
    await sections.getByRole("button", { name: "More sections", exact: true }).click();
    const all = page.getByRole("dialog", { name: "All sections", exact: true });
    for (const label of ["Projects", "Maintenance plans", "Procedures"]) {
      await expect(all.getByRole("link", { name: label, exact: true })).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(all).toBeHidden();
  } else {
    for (const label of ["Equipment", "Projects", "Maintenance plans", "Procedures", "Shopping list"]) {
      await expect(sections.getByRole("link", { name: label, exact: true })).toBeAttached();
    }
  }
  const dialog = page.getByRole("dialog");
  await page.getByRole("searchbox", { name: "Filter equipment" }).fill(name);
  await page.getByRole("button", { name: "Select equipment", exact: true }).click();
  await page.getByRole("checkbox", { name: "Select all filtered", exact: true }).check();
  await page.getByRole("button", { name: "Remove selected", exact: true }).click();
  await expect(dialog).toContainText(name);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();
  await page.getByRole("button", { name: "Remove selected", exact: true }).click();
  await dialog.getByRole("button", { name: "Remove 1", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("link", { name: new RegExp(name) })).toHaveCount(0);
  await page.getByRole("link", { name: "Import from Home Assistant", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: `Select ${name} for bulk import`, exact: true })).toBeVisible();
  await expect(page.getByText(`Already ${name}`, { exact: true })).toHaveCount(0);
  // Archived equipment is preserved in history but must not reappear in the viewer's placeable list.
  const placeableResponse = await page.request.get("/api/house-model/fixture-house/placements?options=placeable");
  expect(placeableResponse.ok()).toBe(true);
  const { placeable } = await placeableResponse.json() as { placeable: { name: string }[] };
  expect(placeable.filter((row) => row.name === name)).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.goto("/equipment");
  await page.getByRole("link", { name: "Systems", exact: true }).click();
  await expect(page).toHaveURL(/\/equipment\/systems$/);
  await expect(page.getByRole("heading", { name: "Systems", exact: true, level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "New system", exact: true }).click();
  await expect(dialog.getByRole("textbox", { name: /^Name/ })).toHaveValue("");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("link", { name: "All equipment", exact: true }).click();
  await page.getByRole("link", { name: "Trash", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Equipment trash", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete permanently", exact: true })).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Filter equipment" }).fill(name);
  await page.getByRole("button", { name: "Select equipment", exact: true }).click();
  await page.getByRole("checkbox", { name: "Select all filtered", exact: true }).check();
  if (!testInfo.project.use.isMobile) await page.setViewportSize({ width: 1000, height: 850 });
  const selectionSummary = page.getByText(/shown · \d+ selected/);
  const deleteButton = page.getByRole("button", { name: "Delete permanently", exact: true });
  const summaryBox = await selectionSummary.boundingBox();
  const buttonBox = await deleteButton.boundingBox();
  expect(summaryBox).not.toBeNull();
  expect(buttonBox).not.toBeNull();
  expect(summaryBox!.y + summaryBox!.height <= buttonBox!.y || summaryBox!.x + summaryBox!.width <= buttonBox!.x).toBe(true);
  await testInfo.attach("equipment-trash-toolbar.png", { body: await page.screenshot(), contentType: "image/png" });
  await deleteButton.click();
  await expect(dialog).toContainText(name);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();
  await deleteButton.click();
  await dialog.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("link", { name: new RegExp(name) })).toHaveCount(0);
  // A record URL opens its surface over the hub; a deleted one says so there instead of a 404.
  await page.goto(equipmentUrl);
  await expect(page.getByRole("dialog", { name: "Equipment", exact: true }).getByRole("status"))
    .toContainText("This record is unavailable");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("link a late registry reading by friendly name, with optional details and a recoverable full search", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const name = `Registry search ${info.project.name} ${Date.now()}`;
  const viewport = haFixtureKey(info.project.name);
  const entityId = `sensor.zzz_e2e_${viewport}_inlet`;
  await page.getByLabel(/^Name/).fill(name);
  await page.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  const overview = unit.getByRole("tabpanel", { name: "Overview" });
  await overview.getByRole("button", { name: "Link Home Assistant", exact: true }).press("Enter");
  await page.getByRole("dialog", { name: "Link a Home Assistant device" }).getByRole("radio", { name: "One reading or control" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Link a Home Assistant entity" });
  const search = dialog.getByRole("searchbox", { name: "Search Home Assistant", exact: true });
  await search.fill("paging sample");
  const rows = dialog.getByRole("list", { name: "Home Assistant entities" });
  await expect(rows.getByRole("button")).toHaveCount(20);
  await dialog.getByRole("button", { name: "Next entities" }).press("Enter");
  await expect(rows.getByRole("button").first()).toContainText("Paging sample 020");
  let failed = false;
  await page.route(url => url.pathname.endsWith("/ha-entities") && url.searchParams.get("q") === `lampomittari ${viewport}`, async route => {
    if (failed) return route.continue();
    failed = true;
    return route.fulfill({ status: 503, body: "{}" });
  });
  await search.fill(`lampomittari ${viewport}`);
  await expect(rows.getByRole("button")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Retry search" }).press("Enter");
  const reading = rows.getByRole("button").filter({ hasText: entityId });
  await expect(reading).toContainText("Lämpömittari");
  await reading.press("Enter");
  await expect(dialog.locator("summary")).toHaveText("Role and note · Status / reading");
  await expect(dialog.getByRole("combobox", { name: "What it is for" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Link it", exact: true }).press("Enter");
  await expect(dialog).toBeHidden();
  await overview.getByRole("button", { name: "Home Assistant", exact: true }).press("Enter");
  const connections = unit.getByRole("tabpanel", { name: "Connections" });
  await expect(connections.getByText(entityId, { exact: true })).toBeVisible();
  await connections.getByRole("button", { name: "Link an entity", exact: true }).press("Enter");
  await expect(dialog.getByRole("list").getByRole("button").filter({ hasText: entityId })).toBeDisabled();

  await page.goto("/settings/home-assistant#device-import");
  await page.getByRole("searchbox", { name: "Search devices" }).fill(`lampomi motion ${viewport}`);
  await expect(page.getByText(`Matched reading · Lämpömittari · ${entityId}`, { exact: true })).toBeVisible();
  const device = `E2E ${viewport} motion`;
  await page.getByRole("button", { name: `Link more to ${device}`, exact: true }).click();
  const more = page.getByRole("dialog", { name: device, exact: true });
  await expect(more.getByRole("combobox", { name: /^Which unit/ })).toContainText(name);
  await expect(more.getByRole("checkbox", { name: "Link the whole device" })).not.toBeChecked();
  await expect(more.getByRole("button", { name: "Link it", exact: true })).toBeDisabled();
  await more.getByRole("combobox", { name: `Role for sensor.e2e_${viewport}_battery` }).click();
  await page.getByRole("option", { name: /^Battery level/ }).click();
  await expect(more.getByRole("checkbox", { name: "Link the whole device" })).not.toBeChecked();
  await expect(more.getByRole("button", { name: "Link it", exact: true })).toBeEnabled();

  // Keep the draft open while another device in the same household changes ownership.
  await more.getByRole("radio", { name: /Create new equipment/ }).click();
  const customName = "Custom name for " + viewport;
  await more.getByRole("textbox", { name: /^Name/ }).fill(customName);
  const other = await page.context().newPage();
  try {
    await other.goto("/settings/home-assistant#device-import");
    await other.getByRole("button", { name: `Link more to ${device}`, exact: true }).click();
    const sharing = other.getByRole("dialog", { name: device, exact: true });
    await sharing.getByRole("checkbox", { name: "Link the whole device" }).click();
    await sharing.getByRole("button", { name: "Link it", exact: true }).click();
    await expect(other).toHaveURL(/\/equipment\/[^/?]+$/);
  } finally { await other.close(); }
  await more.getByRole("button", { name: "Create and link" }).click();
  await expect(more.getByRole("alert")).toContainText("changed");
  await more.getByRole("button", { name: "Refresh choices" }).click();
  await expect(more.getByText(/Review the updated details/)).toBeVisible();
  await expect(more.getByRole("textbox", { name: /^Name/ })).toHaveValue(customName);
  await expect(more.getByRole("checkbox", { name: "Link the whole device" })).not.toBeChecked();
  await expect(more.getByRole("button", { name: "Create and link" })).toBeDisabled();
});

test("review a room across filters and confirm a saved batch after a lost response", async ({ page }, info) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.route("**/api/events?view=activity", route => route.abort());
  const viewport = haFixtureKey(info.project.name);
  const name = `Review ${viewport}-kit`;
  const lamp = `${name} light`;
  const climate = `${name} climate`;
  await login(page, "lucas", { next: "/settings/home-assistant" });
  const nav = page.getByRole("navigation", { name: "Home Assistant sections" });
  await expect(page.getByText("Server setup", { exact: true })).toBeHidden();
  const connection = page.locator("summary").filter({ hasText: "Connection details" });
  await connection.press("Enter");
  await expect(page.getByText("Server setup", { exact: true })).toBeVisible();
  await connection.press("Enter");
  await nav.getByRole("link", { name: "Room matches" }).press("Enter");
  await expect(page.locator("#ha-rooms")).toBeInViewport();
  await nav.getByRole("link", { name: "Devices", exact: true }).press("Enter");
  await expect(page.locator("#device-import")).toBeInViewport();
  const search = page.getByRole("searchbox", { name: "Search devices" });
  await search.fill(name);
  await page.getByRole("button", { name: "Select 2 available devices in Display area", exact: true }).click();
  const open = page.getByRole("button", { name: "Review 2", exact: true });
  await expect(open).toBeInViewport();
  await search.fill(climate);
  await expect(page.getByRole("checkbox", { name: `Select ${lamp} for bulk import` })).toHaveCount(0);
  await expect(page.getByText("1 outside this view", { exact: true })).toBeVisible();
  await open.press("Enter");
  const sheet = page.getByRole("dialog", { name: "Review equipment" });
  await expect(sheet.getByText(lamp, { exact: true })).toBeVisible();
  await expect(sheet.getByText("Room B", { exact: true })).toHaveCount(2);
  const lighting = sheet.getByLabel(`Category for ${lamp}`, { exact: true });
  const heating = sheet.getByLabel(`Category for ${climate}`, { exact: true });
  await expect(lighting).toHaveValue("electrical");
  await expect(heating).toHaveValue("hvac");
  await sheet.getByLabel("Category for all devices").selectOption("other");
  await expect(lighting).toHaveValue("other");
  await sheet.getByRole("button", { name: "Remove hidden" }).click();
  await expect(lighting).toHaveCount(0);
  await heating.selectOption("hvac");
  await sheet.getByRole("button", { name: "Keep choosing" }).click();
  await search.fill(name);
  await page.getByRole("checkbox", { name: `Select ${lamp} for bulk import` }).check();
  await open.click();
  await expect(heating).toHaveValue("hvac");
  await expect(lighting).toHaveValue("electrical");
  const requests: string[] = [];
  await page.route("**/*", async route => {
    const req = route.request();
    if (req.method() !== "POST" || !req.headers()["next-action"]) return route.continue();
    requests.push(req.postData()!);
    if (requests.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await sheet.getByRole("button", { name: "Import 2", exact: true }).click();
  await expect(sheet.getByText(/No confirmation came back/)).toBeVisible();
  await expect(lighting).toBeDisabled();
  await expect(sheet.getByRole("button", { name: /Ignore selected/ })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Confirm import" }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByText("2 added to Equipment", { exact: true })).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe(requests[1]);
  await expect(page.getByText(`Already ${lamp}`, { exact: true })).toHaveCount(1);
  await expect(page.getByText(`Already ${climate}`, { exact: true })).toHaveCount(1);
});

test("same-name devices show a distinct reading before and during review", async ({ page }, info) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const viewport = haFixtureKey(info.project.name);
  const name = `Twin ${viewport}-kit`;
  const address = `light.twins_${viewport}`;
  await login(page, "lucas", { next: "/settings/home-assistant" });
  const search = page.getByRole("searchbox", { name: "Search devices" });
  await search.fill(name);
  const select = page.getByRole("button", { name: "Select 2 available devices in Display area", exact: true });
  await expect(select).toBeVisible();
  const picks = page.getByRole("checkbox", { name: `Select ${name} for bulk import`, exact: true });
  await expect(picks).toHaveCount(2);
  await expect(picks.first()).toHaveAccessibleDescription(new RegExp(address));
  await select.click();
  await page.getByRole("button", { name: "Review 2", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Review equipment" });
  await expect(sheet.getByText(address, { exact: true })).toBeVisible();
  await expect(sheet.getByText(address + "_backup", { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Keep choosing" }).click();
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await search.fill(address);
  await expect(picks).toHaveCount(1);
  await expect(page.getByText(`Matched reading · ${address}`, { exact: true })).toBeVisible();
});

test("a lost command reply can be checked without replaying or discarding edits", async ({ page }) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const registryId = "fixture-light";
  const fixture = { connected: true, entities: [{ registryId, entityId: "light.fixture",
    name: "Fixture light", available: true, state: "off", brightness: 128,
    capabilities: { brightness: true, colorTemperature: false, color: false } }] };
  let posts = 0;
  let polls = 0;
  let requestId = "";
  let account = "";
  await page.route("**/api/equipment/*/controls", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: fixture });
    posts++;
    account = route.request().headers()["x-vh-control-account"]!;
    requestId = route.request().postDataJSON().requestId;
    if (posts === 1) return route.abort();
    await route.fulfill({ status: 409, json: { error: "ha_rejected" } });
  });
  await page.route("**/api/equipment/*/controls/requests/*", async route => {
    expect(route.request().method()).toBe("GET");
    expect(account).toBeTruthy();
    expect(route.request().headers()["x-vh-control-account"]).toBe(account);
    expect(route.request().url().endsWith("/" + requestId)).toBe(true);
    if (++polls <= 3) return route.abort();
    await route.fulfill({ json: { registryId, requestId, status: "sent", commandId: "fixture-command", observed: false } });
  });
  await login(page, "lucas", { next: "/equipment" });
  await page.getByRole("link", { name: /^Yard lamp/ }).click();
  await page.getByRole("tab", { name: "Connections" }).click();
  const panel = page.getByRole("region", { name: "Home Assistant controls" });
  const toggle = panel.getByRole("switch", { name: "Fixture light" });
  const slider = panel.getByRole("slider", { name: "Fixture light brightness" });
  await slider.press("End");
  await toggle.click();
  const check = panel.getByRole("button", { name: "Check status" });
  await expect(check).toBeVisible();
  await expect(toggle).toBeDisabled();
  await expect(slider).toBeDisabled();
  await page.setViewportSize({ width: 375, height: 812 });
  await check.press("Enter");
  await expect(panel.getByRole("status")).toContainText("Sent to Home Assistant");
  await expect(toggle).not.toBeChecked();
  await expect(slider).toHaveValue("100");
  expect(posts).toBe(1);
  expect(polls).toBe(4);
  await panel.getByRole("button", { name: "Apply and turn on" }).click();
  await expect(panel.getByRole("alert")).toContainText("rejected");
  await expect(slider).toHaveValue("100");
  expect(posts).toBe(2);
  expect(polls).toBe(4);
});
