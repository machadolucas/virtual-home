import { expect, test, type Page } from "@playwright/test";
import { addDaysLocal } from "@/domain/time";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

async function openNewSupply(page: Page) {
  await page.getByRole("link", { name: "Add an item", exact: true }).click();
  const record = page.getByRole("dialog", { name: "New supply", exact: true });
  await expect(record).toBeVisible();
  return record;
}

test.beforeEach(async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", (route) => route.abort());
  await login(page, "lucas", { next: "/supplies" });
});

test("creating a supply leaves stock at zero until its first purchase", async ({ page }) => {
  const record = await openNewSupply(page);
  const name = `Supply creation fixture ${Date.now()}`;
  const additional = record.locator("summary").filter({ hasText: "Additional details" });
  const specification = record.getByRole("textbox", { name: "Specification", exact: true });
  const threshold = record.getByRole("textbox", { name: "Reorder threshold", exact: true });
  const supplierLink = record.getByRole("textbox", { name: "Link", exact: true });
  const save = record.getByRole("button", { name: "Add the item", exact: true });

  await expect(record.getByRole("heading", { name: "New supply", exact: true })).toHaveCount(1);
  await expect(record.getByRole("heading", { name: "Add an item", exact: true })).toHaveCount(0);
  await expect(record.getByRole("combobox", { name: "Counting" })).toHaveText("Counted in whole units");
  await expect(record.getByRole("combobox", { name: "Unit" })).toHaveText("pcs");
  await expect(specification).toBeHidden();
  await record.getByRole("textbox", { name: /^Name/ }).fill(name);

  await additional.press("Enter");
  await page.keyboard.press("Tab");
  await expect(specification).toBeFocused();
  await threshold.fill("1,");
  await expect(save).toBeDisabled();
  await additional.press("Enter");
  await expect(threshold).toBeHidden();
  await expect(additional).toContainText("Needs attention");
  await additional.press("Enter");
  await expect(threshold).toHaveValue("1,");
  await threshold.fill("");

  await supplierLink.fill("invalid-url");
  await additional.press("Enter");
  await expect(supplierLink).toBeHidden();
  await save.press("Enter");
  await expect(supplierLink).toBeVisible();
  await expect(supplierLink).toBeFocused();
  await supplierLink.fill("");
  await additional.press("Enter");

  await save.press("Enter");
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const stockDetails = page.locator("summary").filter({ hasText: "Stock details" });
  const shoppingOutlook = page.locator("summary").filter({ hasText: "Shopping outlook" });
  const leadTime = page.locator("details").filter({ has: stockDetails }).getByText("Lead time", { exact: true });
  await expect(leadTime).toBeHidden();
  await stockDetails.press("Enter");
  await expect(leadTime).toBeVisible();
  await stockDetails.press("Enter");
  await expect(shoppingOutlook).toContainText("No purchase suggested");
  await shoppingOutlook.press("Enter");
  await expect(page.getByText("Scheduled tasks need", { exact: true })).toBeVisible();
  await shoppingOutlook.press("Enter");
  await expect(page.getByText("Nothing has moved yet", { exact: true })).toBeVisible();
  await expect(page.getByText(/^0 movement\(s\) shown/)).toBeVisible();
  await page.getByRole("button", { name: "Add purchase", exact: true }).click();
  const purchase = page.getByRole("dialog", { name: "Record a purchase", exact: true });
  await purchase.getByRole("textbox", { name: /^How much arrived/ }).fill("2");
  await purchase.getByRole("button", { name: "Record it", exact: true }).click();
  await expect(purchase).toBeHidden();
  await expect(page.getByText(/^1 movement\(s\) shown/)).toBeVisible();
  await expect(page.getByRole("row", { name: /\+2 pcs.*Purchase/ })).toBeVisible();
});

test("kit contents are accessible before opening optional details", async ({ page }) => {
  const suffix = Date.now();
  const component = `Kit component fixture ${suffix}`;
  const first = await openNewSupply(page);
  await first.getByRole("textbox", { name: /^Name/ }).fill(component);
  await first.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  await page.goto("/supplies");

  const name = `Kit creation fixture ${suffix}`;
  const record = await openNewSupply(page);
  const kit = record.getByRole("checkbox", { name: /^This is a kit/ });
  const contents = record.getByRole("heading", { name: "What is in the kit", exact: true });
  const save = record.getByRole("button", { name: "Add the item", exact: true });
  await record.getByRole("textbox", { name: /^Name/ }).fill(name);
  await expect(kit).toBeVisible();
  await expect(kit).not.toBeChecked();
  await kit.press("Space");
  await expect(contents).toBeVisible();
  await record.getByRole("button", { name: "Add a part", exact: true }).click();
  await expect(save).toBeDisabled();
  await record.getByRole("combobox", { name: "Part in the kit", exact: true }).click();
  await page.getByRole("option", { name: new RegExp(`^${component}`) }).click();
  const amount = record.getByRole("textbox", { name: "How many of this part are in the kit", exact: true });
  await amount.fill("2");
  await kit.press("Space");
  await expect(contents).toBeHidden();
  await kit.press("Space");
  await expect(amount).toHaveValue("2");
  await expect(record.getByRole("textbox", { name: "Specification", exact: true })).toBeHidden();
  await save.click();

  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const contentsPanel = page.getByRole("heading", { name: "What is in the kit", exact: true }).locator("xpath=ancestor::section");
  await expect(contentsPanel.getByRole("link", { name: component, exact: true })).toBeVisible();
  await expect(contentsPanel.getByText("2 pcs", { exact: true })).toBeVisible();
  await expect(page.getByText(/^0 movement\(s\) shown/)).toBeVisible();
  const kitUrl = page.url();
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  const edit = supply.getByRole("button", { name: "Edit details", exact: true });
  const immutableKit = supply.getByRole("checkbox", { name: /^This is a kit/ });
  await edit.click();
  await expect(immutableKit).toBeDisabled();
  await expect(immutableKit).toBeChecked();
  await expect(page).toHaveURL(kitUrl);

  // The filtered hub proves that Close restores the intercepted entry's exact origin.
  await page.goto("/supplies?filter=kits");
  const origin = page.url();
  const openKit = page.getByRole("link", { name: new RegExp(`^${name}`) });
  await openKit.click();
  await expect(page).toHaveURL(kitUrl);
  await edit.click();
  const kitName = supply.getByRole("textbox", { name: /^Name/ });
  const draft = `${name} renamed`;
  await kitName.fill(draft);
  await supply.getByRole("button", { name: "Close", exact: true }).click();
  await expect(supply).toBeHidden();
  await expect(page).toHaveURL(origin);
  await openKit.click();
  await expect(kitName).toHaveValue(draft);
  await expect(page).toHaveURL(kitUrl);

  const discard = supply.getByRole("button", { name: "Discard changes", exact: true });
  page.once("dialog", (dialog) => dialog.dismiss());
  await discard.click();
  await expect(kitName).toHaveValue(draft);
  page.once("dialog", (dialog) => dialog.accept());
  await discard.click();
  await expect(edit).toBeVisible();
  await expect(page).toHaveURL(kitUrl);
  await edit.click();
  await expect(kitName).toHaveValue(name);

  await kitName.fill(draft);
  await supply.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByText("Item saved", { exact: true })).toBeVisible();
  await expect(kitName).toHaveValue(draft);
  await expect(supply.getByRole("heading", { name: draft, exact: true })).toBeVisible();
  await expect(page).toHaveURL(kitUrl);
  await supply.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(origin);
});

test("equipment and its linked supply count deliveries on the household arrival date", async ({ page }) => {
  const name = `Shelf battery fixture ${Date.now()}`;
  const create = await openNewSupply(page);
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the item", exact: true }).press("Enter");
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  const shelf = supply.locator("header").filter({ has: page.getByRole("heading", { name, exact: true }) });
  async function receive(amount: string, tomorrow = false) {
    await supply.getByRole("button", { name: "Add purchase", exact: true }).press("Enter");
    const receipt = page.getByRole("dialog", { name: "Record a purchase", exact: true });
    await receipt.getByRole("textbox", { name: /^How much arrived/ }).fill(amount);
    if (tomorrow) {
      await receipt.locator("summary").filter({ hasText: "Receipt details" }).press("Enter");
      const date = receipt.getByLabel("When it arrived", { exact: true });
      await date.fill(addDaysLocal(await date.inputValue(), 1));
    }
    await receipt.getByRole("button", { name: "Record it", exact: true }).press("Enter");
    await expect(receipt).toBeHidden();
  }
  await receive("1");
  await receive("2", true);
  await expect(shelf).toContainText("2 pcs due in after today");
  const supplyPath = new URL(page.url()).pathname;

  await page.goto("/equipment/new");
  const newUnit = page.getByRole("dialog", { name: "New equipment", exact: true });
  await newUnit.getByRole("textbox", { name: /^Name/ }).fill(`Fixture detector ${Date.now()}`);
  await newUnit.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await unit.getByRole("tab", { name: "Maintenance", exact: true }).press("Enter");
  await unit.getByRole("button", { name: "Edit consumables", exact: true }).press("Enter");
  const edit = page.getByRole("dialog", { name: "What this unit consumes", exact: true });
  await edit.getByRole("button", { name: "Add a line", exact: true }).press("Enter");
  await edit.getByRole("combobox", { name: "Item this unit consumes", exact: true }).press("Enter");
  await page.getByRole("option").filter({ has: page.getByText(name, { exact: true }) }).click();
  await edit.getByRole("combobox", { name: "What role it plays", exact: true }).click();
  await page.getByRole("option", { name: "Battery", exact: true }).click();
  await edit.getByRole("textbox", { name: "How many it takes", exact: true }).fill("2");
  await edit.getByRole("button", { name: "Save", exact: true }).press("Enter");
  const item = unit.getByRole("link", { name, exact: true });
  const line = unit.getByRole("listitem").filter({ has: page.getByRole("link", { name, exact: true }) });
  await expect(line.getByText("1 pcs on hand", { exact: true })).toBeVisible();
  await expect(line.getByText("Not enough for one change", { exact: true })).toBeVisible();
  await expect(item).toHaveAttribute("href", supplyPath);
  await item.press("Enter");
  await expect(shelf.getByText("1 pcs", { exact: true })).toBeVisible();
  await receive("1");
  await expect(shelf.getByText("2 pcs", { exact: true })).toBeVisible();
  await expect(shelf).toContainText("2 pcs due in after today");
  await page.goBack();
  await expect(line.getByText("2 pcs on hand", { exact: true })).toBeVisible();
  await expect(line.getByText("Not enough for one change", { exact: true })).toHaveCount(0);
});
