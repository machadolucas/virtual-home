import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

async function purchase(page: Page, quantity: string) {
  await page.getByRole("button", { name: "Add purchase", exact: true }).click();
  const purchase = page.getByRole("dialog", { name: "Record a purchase", exact: true });
  await purchase.getByRole("textbox", { name: /^How much arrived/ }).fill(quantity);
  await purchase.getByRole("button", { name: "Record it", exact: true }).click();
  await expect(purchase).toBeHidden();
}

test("a stale stock count cannot undo a purchase recorded in another tab", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/supplies/new" });
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(`Stock count fixture ${Date.now()}`);
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;
  await page.goto(path);
  await purchase(page, "5");
  await expect(page.getByText(/^1 movement\(s\) shown/)).toBeVisible();

  const stockTake = page.getByRole("button", { name: "Stock take", exact: true });
  const dialog = page.getByRole("dialog", { name: "Count what is actually there", exact: true });
  const counted = dialog.getByRole("textbox", { name: /^What you counted/ });
  const save = dialog.getByRole("button", { name: "Record the count", exact: true });
  await stockTake.click();
  await expect(dialog.getByText("5 pcs", { exact: true })).toBeVisible();
  await counted.fill("4");
  await expect(dialog.getByText("A difference of -1 pcs will be recorded.", { exact: true })).toBeVisible();

  const second = await page.context().newPage();
  try {
    await second.goto(path);
    await purchase(second, "2");
  } finally {
    await second.close();
  }

  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("The ledger changed while you were counting");
  await expect(counted).toHaveValue("4");
  await expect(save).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText(/^2 movement\(s\) shown/)).toBeVisible();
  await stockTake.click();
  await expect(dialog.getByText("7 pcs", { exact: true })).toBeVisible();
  await expect(counted).toHaveValue("");
  await counted.fill("6");
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("counted 6000 milli (recorded 7000 milli)", { exact: true })).toBeVisible();
});
