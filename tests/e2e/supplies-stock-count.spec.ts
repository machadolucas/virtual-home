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

test("a shelf recount preserves a concurrent purchase and a retried use is recorded once", async ({ page }) => {
  test.setTimeout(90_000);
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

  const stockTake = page.getByRole("button", { name: "Count stock", exact: true });
  const dialog = page.getByRole("dialog", { name: "Count stock", exact: true });
  const counted = dialog.getByRole("textbox", { name: /^Quantity on the shelf/ });
  const save = dialog.getByRole("button", { name: "Save count", exact: true });
  await stockTake.click();
  await expect(dialog).toHaveAccessibleDescription(/5 pcs recorded on the shelf/);
  await expect(dialog.getByRole("textbox")).toHaveCount(1);
  await counted.fill("4");
  await expect(dialog.getByText("1 pcs less than recorded.", { exact: true })).toBeVisible();
  await dialog.getByText("Add a note", { exact: true }).press("Enter");
  await dialog.getByRole("textbox", { name: "Note", exact: true }).fill("Checked the spare shelf");

  const second = await page.context().newPage();
  try {
    await second.goto(path);
    await purchase(second, "2");
  } finally {
    await second.close();
  }

  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("New shelf balance: 7 pcs");
  await expect(counted).toHaveValue("4");
  await expect(save).toHaveCount(0);
  await dialog.getByRole("button", { name: "Review new balance", exact: true }).press("Enter");
  await expect(dialog).toHaveAccessibleDescription(/7 pcs recorded on the shelf/);
  await expect(counted).toBeFocused();
  await expect(counted).toHaveValue("4");
  await expect(dialog.getByRole("textbox", { name: "Note", exact: true })).toHaveValue("Checked the spare shelf");
  await counted.fill("6");
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/Checked the spare shelf.*Shelf count: 6 pcs/)).toBeVisible();

  const use = page.getByRole("button", { name: "Record use", exact: true });
  const usage = page.getByRole("dialog", { name: "Record use", exact: true });
  const used = usage.getByRole("textbox", { name: /^Quantity used/ });
  const saveUse = usage.getByRole("button", { name: "Save use", exact: true });
  await use.press("Enter");
  await expect(used).toBeFocused();
  await expect(used).toHaveValue("1");
  await used.fill("1.5");
  await expect(used).toHaveAccessibleDescription(/whole number/);
  await expect(saveUse).toBeDisabled();
  await used.fill("8");
  await expect(usage.getByRole("status")).toContainText("The shelf balance would be -2 pcs. This would leave negative stock.");
  await expect(saveUse).toBeEnabled();
  await used.fill("2");
  await usage.getByText("Add a note", { exact: true }).press("Enter");
  await usage.getByRole("textbox", { name: "Note", exact: true }).fill("Changed the spare batteries");
  await page.keyboard.press("Escape");
  await expect(usage).toBeHidden();
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  await supply.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/supplies$/);
  await page.getByText("1 unsaved draft", { exact: true }).press("Enter");
  await page.getByRole("link", { name: "Supply", exact: true }).press("Enter");
  await use.press("Enter");
  await expect(used).toHaveValue("2");
  await expect(usage.getByRole("textbox", { name: "Note", exact: true })).toHaveValue("Changed the spare batteries");

  const bodies: string[] = [];
  await page.route(path, async route => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    bodies.push(request.postData() ?? "");
    if (bodies.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await saveUse.press("Enter");
  await expect(usage.getByRole("alert")).toContainText("retry to confirm");
  await expect(used).toBeDisabled();
  await usage.getByRole("button", { name: "Confirm previous save", exact: true }).press("Enter");
  await expect(usage).toBeHidden();
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
  await expect(supply.getByRole("banner").getByText("4 pcs", { exact: true })).toBeVisible();
  const useRow = supply.getByRole("row").filter({ hasText: "Changed the spare batteries" });
  await expect(useRow).toHaveCount(1);
  await expect(useRow).toContainText("household use");
  await expect(useRow).toContainText("−2 pcs");
});

test("a named lot shortage can be recounted from its alert while other shelf stock is retained", async ({ page }) => {
  test.setTimeout(90_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/supplies/new" });
  const name = `Lot count fixture ${Date.now()}`;
  const lotLabel = "Opened fixture box";
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByText(/^Additional details/).press("Enter");
  await create.getByRole("checkbox", { name: "Track individual lots", exact: true }).check();
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  await supply.getByRole("button", { name: "Add a lot", exact: true }).click();
  const addLot = page.getByRole("dialog", { name: "Add a lot", exact: true });
  await addLot.getByRole("textbox", { name: /^Label/ }).fill(lotLabel);
  await addLot.getByRole("button", { name: "Add the lot", exact: true }).click();
  await expect(addLot).toBeHidden();
  await purchase(page, "3");

  async function useFromLot(tab: Page) {
    await tab.getByRole("button", { name: "Record use", exact: true }).click();
    const usage = tab.getByRole("dialog", { name: "Record use", exact: true });
    await usage.getByText("Lot or note", { exact: true }).click();
    await usage.getByRole("combobox", { name: "Lot", exact: true }).click();
    await tab.getByRole("option", { name: new RegExp(lotLabel) }).click();
    await expect(usage.getByRole("status")).toContainText(`${lotLabel} would have`);
    await usage.getByRole("button", { name: "Save use", exact: true }).click();
    await expect(usage).toBeHidden();
  }
  await useFromLot(page);
  await page.goto("/notifications?includeAcknowledged=1");
  const alert = page.getByRole("main").getByRole("listitem").filter({ hasText: name });
  await expect(alert).toContainText(`lot “${lotLabel}” at -1 pcs`);
  await alert.getByRole("link").press("Enter");
  await expect(page).toHaveURL(path);
  await supply.getByRole("button", { name: "Count stock", exact: true }).click();
  const count = page.getByRole("dialog", { name: "Count stock", exact: true });
  const scope = count.getByRole("combobox", { name: "Count scope", exact: true });
  const whole = count.getByRole("textbox", { name: /^Quantity on the shelf/ });
  await expect(scope).toContainText("Whole shelf");
  await expect(count).toHaveAccessibleDescription(/2 pcs recorded on the shelf/);
  await whole.fill("2");
  await scope.click();
  await page.getByRole("option", { name: new RegExp(lotLabel) }).click();
  const counted = count.getByRole("textbox", { name: /^Quantity in this lot/ });
  await expect(counted).toHaveValue("");
  await expect(count).toHaveAccessibleDescription(`${name} · -1 pcs recorded in ${lotLabel}.`);
  await counted.fill("0");
  await scope.click();
  await page.getByRole("option", { name: /^Whole shelf/ }).click();
  await expect(whole).toHaveValue("2");
  await scope.click();
  await page.getByRole("option", { name: new RegExp(lotLabel) }).click();
  await expect(counted).toHaveValue("0");

  const peer = await page.context().newPage();
  try { await peer.goto(path); await useFromLot(peer); } finally { await peer.close(); }
  const save = count.getByRole("button", { name: "Save count", exact: true });
  await save.click();
  await expect(count.getByRole("alert")).toContainText(`${lotLabel} now has -2 pcs recorded`);
  await count.getByRole("button", { name: "Review new balance", exact: true }).click();
  await expect(counted).toHaveValue("0");
  await expect(scope).toContainText(lotLabel);
  await save.click();
  await expect(count).toBeHidden();
  const adjustment = supply.getByRole("row").filter({ hasText: "Shelf count: 0 pcs" });
  await expect(adjustment).toContainText(`Lot ${lotLabel}`);
  await expect(adjustment).toContainText("+2 pcs");
  await expect(supply.getByRole("banner").getByText("3 pcs", { exact: true })).toBeVisible();
  await page.goto("/notifications?includeAcknowledged=1");
  await expect(alert).toHaveCount(0);
});
