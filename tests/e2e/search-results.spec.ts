import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("browse a result type from its first match, refine within it and reopen the same search", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/supplies/new" });
  const prefix = `Lamp spare ${Date.now()}`;
  for (let i = 1; i <= 5; i++) {
    if (i > 1) await page.goto("/supplies/new");
    const form = page.getByRole("dialog", { name: "New supply", exact: true });
    await form.getByLabel(/^Name/).fill(`${prefix} ${i}`);
    await form.getByRole("button", { name: "Add the item", exact: true }).click();
    await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  }
  await page.goto("/search?q=lamp");
  const main = page.getByRole("main");
  const supplies = main.locator("section").filter({ has: page.getByRole("heading", { name: "Supplies", exact: true }) });
  await expect(supplies.getByRole("listitem")).toHaveCount(4);
  await expect(main.getByRole("heading", { name: "Equipment", exact: true })).toBeVisible();
  await supplies.getByRole("link", { name: "View all supplies" }).press("Enter");
  await expect(page).toHaveURL(/kind=supplies/);
  const search = main.getByRole("searchbox", { name: "Search the house" });
  await search.fill(prefix);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === "/search" && url.searchParams.get("q") === prefix, async route => {
    await delayed;
    await route.continue();
  });
  try {
    await main.getByRole("button", { name: "Search", exact: true }).press("Enter");
    await expect(main.getByRole("button", { name: "Searching…" })).toBeVisible();
    await expect(main.locator('[aria-label="Matching records"]')).toHaveAttribute("inert", "");
  } finally {
    release();
  }
  await expect(page).toHaveURL(url => url.searchParams.get("q") === prefix && url.searchParams.get("kind") === "supplies");
  await expect(supplies.getByRole("listitem")).toHaveCount(5);
  await expect(main.getByRole("heading", { name: "Equipment", exact: true })).toHaveCount(0);
  const filtered = page.url();
  const first = supplies.getByRole("link", { name: `${prefix} 1`, exact: true });
  await first.press("Enter");
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  await expect(supply.getByRole("heading", { name: `${prefix} 1`, exact: true })).toBeVisible();
  await supply.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(filtered);
  await expect(search).toHaveValue(prefix);
  await page.goto(filtered + "&page=77");
  await expect(main.getByRole("heading", { name: "No results on this page" })).toBeVisible();
  await main.getByRole("link", { name: "First page of results" }).press("Enter");
  await expect(supplies.getByRole("listitem")).toHaveCount(5);
  await main.getByRole("link", { name: "All result types" }).press("Enter");
  await expect(page).toHaveURL(url => !url.searchParams.has("kind") && url.searchParams.get("q") === prefix);
});
