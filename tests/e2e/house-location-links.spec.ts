import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("open a floor from search and follow a saved room link", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/search?q=Lower&kind=rooms" });
  const places = page.getByRole("main").locator("section").filter({ has: page.getByRole("heading", { name: "Places", exact: true }) });
  const floor = places.getByRole("link", { name: /^Lower floor/ });
  await expect(floor).toHaveAttribute("href", "/house?sel=floor:f-lower");
  await floor.press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("sel") === "floor:f-lower");
  const response = await page.request.get("/api/search?q=Room+A&kind=rooms");
  expect(response.ok()).toBe(true);
  const result = await response.json() as { groups: { hits: { id: string; label: string }[] }[] };
  const room = result.groups.flatMap(group => group.hits).find(hit => hit.label === "Room A");
  expect(room).toBeDefined();
  await page.goto(`/house?location=${encodeURIComponent(room!.id)}`);
  await expect(page).toHaveURL(url => !url.searchParams.has("location") && url.searchParams.get("sel") === "room:r-l-a");
});

test("scope equipment to the rooms on one floor and recover from a removed location", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const name = `Location fixture ${Date.now()}`;
  const form = page.getByRole("dialog", { name: "New equipment", exact: true });
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.getByRole("combobox", { name: "Location", exact: true }).click();
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
  const places = await page.request.get("/api/search?q=floor&kind=rooms");
  expect(places.ok()).toBe(true);
  const result = await places.json() as { groups: { hits: { id: string; label: string }[] }[] };
  const floors = result.groups.flatMap(group => group.hits);
  const directory = (floor: string) => `/equipment?location=${encodeURIComponent(floors.find(hit => hit.label === floor)!.id)}`;
  await page.goto(directory("Lower floor"));
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Equipment in Lower floor", exact: true })).toBeVisible();
  const item = main.getByRole("link", { name: new RegExp(`^${name}\\b`) });
  await item.press("Enter");
  await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(item).toBeFocused();
  await page.goto(directory("Upper floor"));
  await expect(main.getByRole("heading", { name: "Equipment in Upper floor", exact: true })).toBeVisible();
  await expect(item).toHaveCount(0);
  await page.goto("/house?location=removed-fixture-location");
  await expect(main.getByRole("heading", { name: "Location unavailable" })).toBeVisible();
  await main.getByRole("link", { name: "All equipment", exact: true }).press("Enter");
  await expect(item).toBeVisible();
});
