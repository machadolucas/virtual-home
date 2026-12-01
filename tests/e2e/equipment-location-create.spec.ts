import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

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
