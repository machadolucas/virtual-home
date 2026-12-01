import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("supply filters follow the list and keep a search typed while changing views", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/supplies/new" });
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  const name = `Replacement filter ${Date.now()}`;
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);

  await page.goto("/supplies");
  const everything = page.getByRole("radio", { name: /^Everything/ });
  const kits = page.getByRole("radio", { name: /^Kits/ });
  const search = page.getByRole("searchbox", { name: "Search supplies" });
  const item = page.getByRole("link").filter({ hasText: name });
  await expect(everything).toBeChecked();
  await expect(item).toBeVisible();

  await search.fill(name);
  await kits.press("Space");
  await expect(kits).toBeChecked();
  await expect(page.getByText(`No item matches “${name}”`, { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("q")).toBe(name);
  expect(new URL(page.url()).searchParams.get("filter")).toBe("kits");
  await page.reload();
  await expect(kits).toBeChecked();
  await expect(search).toHaveValue(name);
  await page.getByRole("link", { name: "Search all supplies" }).click();
  await expect(everything).toBeChecked();
  await expect(item).toBeVisible();
  await expect(search).toHaveValue(name);
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(search).toBeFocused();
  await expect(page).toHaveURL(/\/supplies$/);
  await page.goto("/supplies?filter=unrecognised");
  await expect(everything).toBeChecked();
  await expect(item).toBeVisible();
});
