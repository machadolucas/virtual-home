import { expect, test, type Page } from "@playwright/test";
import { haFixtureKey, login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function fixtureLocation(page: Page, name: string) {
  const response = await page.request.get("/api/search", { params: { q: name, kind: "rooms" } });
  expect(response.ok()).toBe(true);
  const result = await response.json() as { groups: { hits: { id: string; label: string }[] }[] };
  const location = result.groups.flatMap(group => group.hits).find(hit => hit.label === name);
  if (!location) throw new Error(`Fixture location missing: ${name}`);
  const query = `?location=${encodeURIComponent(location.id)}`;
  return { id: location.id, directory: `/equipment${query}`, creator: `/equipment/new${query}` };
}

const sheet = (page: Page) => page.getByRole("dialog", { name: /^New equipment/ });
const nameField = (page: Page) => sheet(page).getByRole("textbox", { name: /^Name/ });
async function closeCreator(page: Page) {
  await sheet(page).getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(sheet(page)).toBeHidden();
}
const placeField = (page: Page) => sheet(page).getByRole("combobox", { name: "Location", exact: true });
const add = (page: Page, location?: string) => page.getByRole("main").getByRole("link", {
  name: location ? `Add equipment in ${location}` : "Add equipment", exact: true,
});

test.beforeEach(async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment" });
});

test("connect an existing unit to a whole device found by reading, then recover a lost confirmation", async ({ page }, info) => {
  const key = haFixtureKey(info.project.name);
  const room = await fixtureLocation(page, "Room B");
  const name = `Room unit ${key} ${Date.now()}`;
  const device = `Fixture ${key} monitor`;
  const battery = `sensor.monitor_${key}_battery`;
  // Keep the receipt retry independent of an automatic workspace reload.
  await page.route("**/api/events?view=activity", route => route.abort());
  await page.goto(room.creator);
  await nameField(page).fill(name);
  await sheet(page).getByRole("button", { name: "Add the equipment" }).press("Enter");
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  const overview = record.getByRole("tabpanel", { name: "Overview" });
  await overview.getByRole("button", { name: "Link Home Assistant" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Link a Home Assistant device" });
  const search = dialog.getByRole("searchbox", { name: "Search Home Assistant" });
  await expect(search).toBeFocused();
  await expect(dialog.getByRole("radio", { name: "Whole device" })).toBeChecked();
  await expect(dialog.getByText(`${name} · Room B`, { exact: true })).toBeVisible();
  const options = dialog.getByRole("list", { name: "Home Assistant devices" });
  const candidate = options.getByRole("button").filter({ hasText: device });
  await expect(candidate).toContainText("Same room");
  await search.fill("absent product");
  await expect(dialog.getByText(/No devices found/)).toBeVisible();
  await search.fill(`lampokayra ${key}`);
  await candidate.press("Enter");
  const preview = dialog.getByRole("group", { name: "Review this device" });
  await expect(preview).toBeFocused();
  await expect(preview).toContainText("3 readings · 1 control");
  await expect(preview).toContainText("Unavailable");
  await expect(preview).toContainText("68 %");
  const monitor = dialog.getByRole("checkbox", { name: /Use this battery/ });
  await expect(monitor).toBeChecked();
  await monitor.press("Space");
  await expect(monitor).not.toBeChecked();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await overview.getByRole("button", { name: "Link Home Assistant" }).press("Enter");
  await expect(monitor).not.toBeChecked();
  await monitor.press("Space");
  const attempts: string[] = [];
  const recordPath = new URL(page.url()).pathname;
  await page.route(url => url.pathname === recordPath, async route => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    attempts.push(request.postData() ?? "");
    if (attempts.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await dialog.getByRole("button", { name: "Link device", exact: true }).press("Enter");
  await expect(monitor).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Choose another device" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Confirm link" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await overview.getByRole("button", { name: "Link Home Assistant" }).press("Enter");
  await expect(monitor).toBeChecked();
  await expect(monitor).toBeDisabled();
  await dialog.getByRole("button", { name: "Confirm link" }).press("Enter");
  await expect(dialog).toBeHidden();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toBe(attempts[0]);
  await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
  await overview.getByRole("button", { name: "Home Assistant", exact: true }).press("Enter");
  const connections = record.getByRole("tabpanel", { name: "Connections" });
  await expect(connections.getByText(device, { exact: true })).toHaveCount(1);
  await expect(connections.getByText(battery, { exact: true })).toHaveCount(1);
  await expect(connections.getByRole("switch", { name: "Fan relay" })).toBeVisible();
  const live = connections.getByRole("region", { name: "Device readings" });
  await expect(live).toContainText("Lämpökäyrä");
  await expect(live).toContainText("Unavailable");
  await expect(live).toContainText("68 %");
  await expect(connections.getByText("68 %", { exact: true })).toHaveCount(1);
  await expect(connections.getByText("no reading cached", { exact: true })).toHaveCount(0);
  await connections.getByRole("button", { name: "Link a device" }).press("Enter");
  await search.fill(battery);
  await expect(dialog.getByText(/No devices found/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(connections.getByRole("button", { name: "Link a device" })).toBeFocused();
});

test("adding from a room keeps the list, filter and draft when the storage location changes", async ({ page }) => {
  const room = await fixtureLocation(page, "Room A");
  const otherRoom = await fixtureLocation(page, "Room B");
  const name = `Room addition ${Date.now()}`;
  const detail = page.getByRole("dialog", { name: "Equipment", exact: true });
  const main = page.getByRole("main");

  await page.goto(room.creator);
  await expect(placeField(page)).toHaveText("Room A");
  await nameField(page).fill(name);
  await sheet(page).getByRole("button", { name: "Add the equipment" }).press("Enter");
  await expect(detail.getByRole("heading", { name, exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(room.directory);
  await expect(main.getByRole("link", { name: new RegExp(`^${name}\\b`) })).toBeVisible();

  const filter = main.getByRole("searchbox", { name: "Filter equipment" });
  await filter.fill(name);
  await expect(add(page, "Room A")).toHaveAttribute("href", room.creator);
  await add(page, "Room A").press("Enter");
  await expect(placeField(page)).toHaveText("Room A");
  const second = `Moved fixture ${Date.now()}`;
  await nameField(page).fill(second);
  await placeField(page).press("Enter");
  await page.getByRole("option", { name: /^Room B(?:\s|$)/ }).click();
  await closeCreator(page);
  await expect(page).toHaveURL(room.directory);
  await expect(add(page, "Room A")).toBeFocused();
  await expect(filter).toHaveValue(name);
  await add(page, "Room A").press("Enter");
  await expect(nameField(page)).toHaveValue(second);
  await expect(placeField(page)).toHaveText("Room B");
  await expect(sheet(page).getByRole("link", { name: "Import from Home Assistant", exact: true }))
    .toHaveAttribute("href", `/home-assistant?importLocation=${encodeURIComponent(otherRoom.id)}`);
  await sheet(page).getByRole("button", { name: "Add the equipment" }).press("Enter");
  await expect(detail.getByRole("heading", { name: second, exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(room.directory);
  await page.goto(otherRoom.directory);
  await expect(main.getByRole("link", { name: new RegExp(`^${second}\\b`) })).toBeVisible();
});

test("room and ordinary creators keep separate drafts, and an ambiguous room requires a fresh choice", async ({ page }) => {
  const room = await fixtureLocation(page, "Room A");
  await page.goto(room.directory);
  await add(page, "Room A").press("Enter");
  await nameField(page).fill("Room-specific draft");
  await closeCreator(page);
  await page.getByRole("link", { name: "All equipment", exact: true }).press("Enter");
  await expect(page).toHaveURL("/equipment");
  await expect(add(page)).toHaveAttribute("href", "/equipment/new");
  await add(page).press("Enter");
  await expect(page).toHaveURL("/equipment/new");
  await expect(nameField(page)).toHaveValue("");
  await expect(placeField(page)).toHaveText("No location");
  await nameField(page).fill("Household draft");
  await closeCreator(page);

  // An unmapped room's Places result opens its equipment directory. Supply that search result
  // for Room B, which has geometry in the standard fixture, and use the real directory and editor.
  const secondRoom = await fixtureLocation(page, "Room B");
  await page.route(url => url.pathname === "/api/search" && url.searchParams.get("q") === "Room B", route =>
    route.fulfill({ json: { groups: [{ kind: "rooms", label: "Places", hasMore: false, hits: [
      { id: secondRoom.id, label: "Room B", secondary: "Equipment list", href: secondRoom.directory },
    ] }] } }), { times: 1 });
  const search = page.getByRole("combobox", { name: "Search the house", exact: true });
  await search.fill("Room B");
  await expect(page.getByRole("option", { name: /Room B.*Equipment list/ })).toBeVisible();
  await search.press("Enter");
  await expect(page).toHaveURL(secondRoom.directory);
  await expect(add(page, "Room B")).toHaveAttribute("href", secondRoom.creator);
  await add(page, "Room B").press("Enter");
  await expect(page).toHaveURL(secondRoom.creator);
  await expect(nameField(page)).toHaveValue("");
  await expect(placeField(page)).toHaveText("Room B");
  await nameField(page).fill("Second room draft");
  await closeCreator(page);
  await expect(page).toHaveURL(secondRoom.directory);
  const drafts = page.locator("details.vh-record-drafts");
  await expect(drafts.locator("summary")).toHaveText("3 unsaved drafts");
  await drafts.locator("summary").press("Enter");
  await drafts.getByRole("link", { name: "New equipment from Room A" }).press("Enter");
  await expect(nameField(page)).toHaveValue("Room-specific draft");
  await expect(placeField(page)).toHaveText("Room A");
  await closeCreator(page);
  await drafts.getByRole("link", { name: "New equipment", exact: true }).press("Enter");
  await expect(nameField(page)).toHaveValue("Household draft");
  await expect(placeField(page)).toHaveText("No location");
  // A fresh tab has no retained drafts and follows the exact shared link.
  const direct = await page.context().newPage();
  for (const invalid of ["/equipment/new?location=removed-fixture", `${room.creator}&location=another`]) {
    await direct.goto(invalid);
    await expect(sheet(direct).getByRole("heading", { name: "Location unavailable" })).toBeVisible();
    await expect(nameField(direct)).toHaveCount(0);
    await sheet(direct).getByRole("link", { name: "Start a new equipment record" }).press("Enter");
    await expect(placeField(direct)).toHaveText("No location");
  }
  const floor = await fixtureLocation(direct, "Lower floor");
  await direct.goto(floor.creator);
  await expect(placeField(direct)).toHaveText("Lower floor");
  await sheet(direct).getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await expect(direct).toHaveURL(floor.directory);
  await direct.goto(`${room.directory}&view=trash`);
  await expect(direct.getByRole("main").getByRole("link", { name: /^Add equipment/ })).toHaveCount(0);
  await direct.close();
});

test("room import keeps the destination through search and returns to the room after creation", async ({ page }, info) => {
  const room = await fixtureLocation(page, "Room A");
  const source = `E2E ${haFixtureKey(info.project.name)} weather`;
  const name = `Weather display ${Date.now()}`;
  const importPath = `/home-assistant?importLocation=${encodeURIComponent(room.id)}`;
  await page.goto(room.directory);
  await expect(page.getByRole("link", { name: "Import from Home Assistant", exact: true })).toHaveAttribute("href", importPath);
  await add(page, "Room A").click();
  await sheet(page).getByRole("link", { name: "Import from Home Assistant", exact: true }).click();
  await expect(page).toHaveURL(importPath);
  await expect(page.getByRole("heading", { name: "Add from Home Assistant in Room A" })).toBeVisible();
  await page.getByRole("button", { name: "New equipment from Mapped fixture display", exact: true }).click();
  const conflict = page.getByRole("dialog", { name: "Mapped fixture display", exact: true });
  await expect(conflict.getByText(/You started in Room A.*Room B/)).toBeVisible();
  await expect(conflict.getByRole("button", { name: "Create and link" })).toBeDisabled();
  await conflict.getByRole("combobox", { name: "Location", exact: true }).click();
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await expect(conflict.getByRole("button", { name: "Create and link" })).toBeEnabled();
  await conflict.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search devices" }).fill(source);
  await expect(page).toHaveURL(url => url.searchParams.get("q") === source && url.searchParams.get("importLocation") === room.id);
  await page.getByRole("button", { name: `New equipment from ${source}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: source, exact: true });
  const save = dialog.getByRole("button", { name: "Create and link" });
  await expect(dialog.getByRole("combobox", { name: "Location", exact: true })).toHaveText("Room A");
  await expect(dialog.getByRole("textbox", { name: /^Name/ })).toHaveValue(source);
  await dialog.getByRole("textbox", { name: /^Name/ }).fill(name);
  await dialog.locator("summary").filter({ hasText: "Connections" }).click();
  const whole = dialog.getByRole("checkbox", { name: /Link the whole device/ });
  await whole.click();
  await expect(save).toBeDisabled();
  await whole.click();
  await save.click();
  const detail = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(detail.getByRole("heading", { name, exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(room.directory);
  await expect(page.getByRole("main").getByRole("link", { name: new RegExp(name) })).toBeVisible();
  await page.goto(importPath + "&importLocation=another");
  await expect(page.getByText("Location unavailable", { exact: true })).toBeVisible();
});
