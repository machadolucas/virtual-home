import { expect, test, type Page } from "@playwright/test";
import { E2E_RECEIPT_SHELVES, login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

const shoppingPath = "/supplies/shopping";

async function createSuggestion(page: Page, name: string, threshold: string, target: string, estimated = false, initialShelf?: string) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", (route) => route.abort());
  await login(page, "lucas", { next: "/supplies/new" });
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  if (initialShelf) {
    await create.getByRole("combobox", { name: "Where it lives", exact: true }).click();
    await page.getByRole("option", { name: new RegExp(`^${initialShelf}`) }).click();
  }
  if (estimated) {
    await create.getByRole("combobox", { name: "Counting" }).click();
    await page.getByRole("option", { name: /^Estimated remaining/ }).click();
    await create.getByRole("combobox", { name: "Unit" }).click();
    await page.getByRole("option", { name: "l", exact: true }).click();
    await create.getByRole("checkbox", { name: /^Track individual lots/ }).check();
  }
  await create.locator("summary").filter({ hasText: "Additional details" }).click();
  await create.getByRole("textbox", { name: "Reorder threshold", exact: true }).fill(threshold);
  await create.getByRole("textbox", { name: "Reorder target", exact: true }).fill(target);
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  return new URL(page.url()).pathname;
}

async function addSupplierPack(page: Page, supplierName: string) {
  await page.getByRole("button", { name: "Add a supplier", exact: true }).click();
  const supplier = page.getByRole("dialog", { name: "Add a supplier", exact: true });
  await supplier.getByRole("textbox", { name: /^Supplier(?:\s*\(required\))?$/ }).fill(supplierName);
  await supplier.getByRole("textbox", { name: "Pack size", exact: true }).fill("3");
  await supplier.getByRole("button", { name: "Add", exact: true }).click();
  await expect(supplier).toBeHidden();
}

async function expectOneReceipt(page: Page, path: string, name: string, amount: string) {
  await page.goto(path);
  await expect(page.getByText(/^1 movement\(s\) shown/)).toBeVisible();
  const ledger = page.getByRole("table", { name: `Stock movements for ${name}, newest first` });
  const purchase = ledger.getByRole("row").filter({ hasText: "Purchase" });
  await expect(purchase).toHaveCount(1);
  await expect(purchase.getByRole("cell", { name: amount, exact: true })).toBeVisible();
  return purchase;
}

test("shopping hints distinguish a suggestion from pack total, and receipt records actual quantity", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("Fixture clipboard unavailable")) },
    });
  });
  const name = `Partial arrival fixture ${Date.now()}`;
  const supplier = "Pack shop fixture";
  const path = await createSuggestion(page, name, "2", "5");
  await addSupplierPack(page, supplier);
  await page.goto(shoppingPath);
  const item = page.getByRole("link", { name, exact: true });
  const open = page.getByRole("button", { name: `Record arrival for ${name}`, exact: true });
  const receipt = page.getByRole("dialog", { name: `Record arrival for ${name}`, exact: true });
  const amount = receipt.getByRole("textbox", { name: /^How much arrived/ });
  const save = receipt.getByRole("button", { name: "Record receipt", exact: true });
  const plainText = page.getByRole("textbox", { name: "The shopping list as plain text", exact: true });
  await expect(item).toBeVisible();
  await expect(plainText).toBeHidden();
  await page.getByRole("button", { name: "Copy shopping list", exact: true }).click();
  await expect(plainText).toBeFocused();
  await expect(plainText).toHaveValue(new RegExp(name));
  await expect(page.getByRole("button", { name: "Hide plain text", exact: true })).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Hide plain text", exact: true }).click();

  const submissions: string[] = [];
  await page.route(url => url.pathname === shoppingPath, async (route) => {
    const request = route.request();
    if (request.method() === "POST" && request.headers()["next-action"]) submissions.push(request.postData() ?? "");
    await route.continue();
  });
  await open.click();
  await expect(amount).toHaveValue("");
  await expect(amount).toBeFocused();
  await expect(save).toBeDisabled();
  const details = receipt.locator("summary").filter({ hasText: "Receipt details" });
  await expect(details).toContainText(/Date: Today, .* · No storage place set/);
  await expect(receipt.getByRole("textbox", { name: "Unit price", exact: true })).toBeHidden();
  await expect(receipt.getByLabel("When it arrived", { exact: true })).toBeHidden();
  await expect(receipt.getByRole("textbox", { name: "Note", exact: true })).toBeHidden();
  await expect(receipt.getByText(`Listed supplier: ${supplier}`, { exact: true })).toBeVisible();
  await expect(receipt.getByText("2 packs of 3 pcs = 6 pcs", { exact: true })).toBeVisible();
  await receipt.getByRole("button", { name: "Use suggested 5 pcs", exact: true }).click();
  await expect(amount).toHaveValue("5");
  await receipt.getByRole("button", { name: "Use pack total 6 pcs", exact: true }).click();
  await expect(amount).toHaveValue("6");
  expect(submissions).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(receipt).toBeHidden();
  await page.getByRole("button", { name: `Resume receipt for ${name}` }).click();
  await expect(amount).toHaveValue("6");
  expect(submissions).toHaveLength(0);
  await receipt.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(receipt).toBeHidden();
  expect(submissions).toHaveLength(0);
  await expect(item).toBeVisible();
  await expect(page).toHaveURL(/\/supplies\/shopping$/);

  await open.click();
  await expect(amount).toHaveValue("");
  await receipt.getByRole("button", { name: "Use pack total 6 pcs", exact: true }).click();
  await amount.fill("2");
  await save.click();
  await expect(receipt).toBeHidden();
  await expect(item).toBeHidden();
  await expect(page).toHaveURL(/\/supplies\/shopping$/);
  expect(submissions).toHaveLength(1);
  await expectOneReceipt(page, path, name, "+2 pcs");
});

test("an unconfirmed arrival keeps its retry after the shopping row disappears", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) === "/api/events?view=activity") {
          window.addEventListener("fixture-shopping-refresh", () => this.dispatchEvent(new Event("activity")));
        }
      }
    };
  });
  const name = `Lost shopping arrival fixture ${Date.now()}`;
  const path = await createSuggestion(page, name, "1", "4");
  await page.goto(shoppingPath);
  const open = page.getByRole("button", { name: `Record arrival for ${name}`, exact: true });
  const receipt = page.getByRole("dialog", { name: `Record arrival for ${name}`, exact: true });
  const amount = receipt.getByRole("textbox", { name: /^How much arrived/ });
  const submissions: string[] = [];
  await page.route(url => url.pathname === shoppingPath, async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    submissions.push(request.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort();
  });
  await open.click();
  await receipt.getByRole("button", { name: "Use suggested 4 pcs", exact: true }).click();
  const details = receipt.locator("summary").filter({ hasText: "Receipt details" });
  await details.press("Enter");
  const note = receipt.getByRole("textbox", { name: "Note", exact: true });
  await note.fill("Fixture original delivery");
  await receipt.getByLabel("When it arrived", { exact: true }).fill("2025-02-14");
  await expect(details).toContainText("Date: 14 Feb 2025");
  await expect(details).toContainText("Note added");
  await receipt.getByRole("button", { name: "Record receipt", exact: true }).click();
  await expect(receipt.getByRole("alert")).toContainText("retry to confirm");
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-shopping-refresh")));
  // The dialog makes background rows inaccessible even before a refresh. Inspect the DOM.
  await expect(page.locator(`a[href="${path}"]`)).toHaveCount(0);
  await expect(receipt).toBeVisible();
  await expect(amount).toBeDisabled();
  await expect(amount).toHaveValue("4");
  await receipt.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(receipt).toBeHidden();
  await page.getByRole("button", { name: `Resume receipt for ${name}`, exact: true }).click();
  await expect(amount).toHaveValue("4");
  await expect(amount).toBeDisabled();
  await expect(note).toBeVisible();
  await expect(note).toBeDisabled();
  await expect(note).toHaveValue("Fixture original delivery");
  await receipt.getByRole("button", { name: "Confirm purchase", exact: true }).click();
  await expect(receipt).toBeHidden();
  await expect(page.getByRole("button", { name: `Resume receipt for ${name}`, exact: true })).toBeHidden();
  await expect(page).toHaveURL(/\/supplies\/shopping$/);
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toContain("Fixture original delivery");
  expect(submissions[1]).toBe(submissions[0]);
  const purchase = await expectOneReceipt(page, path, name, "+4 pcs");
  await expect(purchase.getByRole("cell", { name: "2025-02-14", exact: true })).toBeVisible();
});

test("a new lot can be received from Shopping or the supply record without losing the receipt draft", async ({ page }) => {
  const name = `New receipt lot fixture ${Date.now()}`;
  const path = await createSuggestion(page, name, "1", "3", true);
  await page.goto(shoppingPath);
  await page.getByRole("button", { name: `Record arrival for ${name}`, exact: true }).click();
  const shopping = page.getByRole("dialog", { name: `Record arrival for ${name}`, exact: true });
  const amount = shopping.getByRole("textbox", { name: /^How much arrived/ });
  await amount.fill("1,5");
  await shopping.getByText("Receipt details", { exact: true }).click();
  await shopping.getByRole("combobox", { name: "Which lot", exact: true }).click();
  await page.getByRole("option", { name: "New lot", exact: true }).click();
  const label = shopping.getByRole("textbox", { name: /^Lot label/ });
  await expect(shopping.getByRole("alert")).toHaveCount(0);
  await label.focus();
  await label.press("Tab");
  await expect(shopping.getByRole("alert")).toHaveText(/Enter a label for the lot/);
  await label.fill("Batch A");
  const save = shopping.getByRole("button", { name: "Record receipt", exact: true });
  await expect(save).toBeDisabled();
  await shopping.getByLabel("Expires on", { exact: true }).fill("2035-09-10");
  const fullSize = shopping.getByRole("textbox", { name: /^Full size/ });
  await fullSize.focus();
  await fullSize.press("Tab");
  await expect(shopping.getByRole("alert")).toHaveText(/Enter the full size/);
  await fullSize.fill("2");
  await shopping.getByRole("button", { name: "Close", exact: true }).first().click();
  await page.getByRole("button", { name: `Resume receipt for ${name}`, exact: true }).click();
  await expect(label).toHaveValue("Batch A");
  await expect(amount).toHaveValue("1,5");
  await save.click();
  await expect(shopping).toBeHidden();

  await page.goto(path);
  const lots = page.locator("section").filter({ has: page.getByRole("heading", { name: "Lots", exact: true }) });
  await expect(lots.getByText("Batch A", { exact: true })).toBeVisible();
  await expect(lots.getByText("Expires 2035-09-10", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add purchase", exact: true }).click();
  const purchase = page.getByRole("dialog", { name: "Record a purchase", exact: true });
  await purchase.getByText("Receipt details", { exact: true }).click();
  const choice = purchase.getByRole("combobox", { name: "Which lot", exact: true });
  await choice.click();
  await page.getByRole("option", { name: "New lot", exact: true }).click();
  const directLabel = purchase.getByRole("textbox", { name: /^Lot label/ });
  await directLabel.fill("Batch A");
  await purchase.getByRole("textbox", { name: /^Full size/ }).fill("1");
  const record = purchase.getByRole("button", { name: "Record it", exact: true });
  await record.click();
  await expect(purchase.getByRole("alert")).toContainText("A lot already uses this label");
  await purchase.getByRole("button", { name: "Use existing lot Batch A", exact: true }).click();
  await expect(choice).toHaveText("Batch A");
  await expect(purchase.getByRole("alert")).toHaveCount(0);
  await record.click();
  await expect(purchase).toBeHidden();
  await expect(lots.getByRole("listitem")).toHaveCount(1);
  await expect(page.getByText(/^2 movement\(s\) shown/)).toBeVisible();

  await page.getByRole("button", { name: "Add purchase", exact: true }).click();
  await purchase.getByText("Receipt details", { exact: true }).click();
  await choice.click();
  await page.getByRole("option", { name: "New lot", exact: true }).click();
  await directLabel.fill("Batch B");
  await purchase.getByRole("textbox", { name: /^Full size/ }).fill("1");
  await record.click();
  await expect(purchase).toBeHidden();
  await expect(lots.getByText("Batch B", { exact: true })).toBeVisible();
  await expect(page.getByText(/^3 movement\(s\) shown/)).toBeVisible();
});

test("estimated supplies can record a measured arrival against their existing lot", async ({ page }) => {
  const name = `Estimated shopping arrival fixture ${Date.now()}`;
  const path = await createSuggestion(page, name, "1,5", "2,25", true);
  await page.getByRole("button", { name: "Add a lot", exact: true }).click();
  const lot = page.getByRole("dialog", { name: "Add a lot", exact: true });
  await lot.getByRole("textbox", { name: /^Label/ }).fill("Fixture closed container");
  await lot.getByRole("textbox", { name: /^Full size/ }).fill("2");
  await lot.getByRole("button", { name: "Add the lot", exact: true }).click();
  await expect(lot).toBeHidden();
  await page.goto(shoppingPath);
  await page.getByRole("button", { name: `Record arrival for ${name}`, exact: true }).click();
  const receipt = page.getByRole("dialog", { name: `Record arrival for ${name}`, exact: true });
  const amount = receipt.getByRole("textbox", { name: /^How much arrived/ });
  await amount.fill("1,5");
  const details = receipt.locator("summary").filter({ hasText: "Receipt details" });
  const lotChoice = receipt.getByRole("combobox", { name: "Which lot", exact: true });
  await expect(details).toContainText("Choose a lot");
  await expect(lotChoice).toBeHidden();
  await details.press("Enter");
  await lotChoice.click();
  await page.getByRole("option", { name: "Fixture closed container", exact: true }).click();
  await expect(details).toContainText("Lot: Fixture closed container");

  const note = receipt.getByRole("textbox", { name: "Note", exact: true });
  const longNote = "x".repeat(501);
  await note.fill(longNote);
  await details.press("Enter");
  await expect(note).toBeHidden();
  const save = receipt.getByRole("button", { name: "Record receipt", exact: true });
  await save.click();
  await expect(note).toBeVisible();
  await expect(note).toHaveValue(longNote);
  await expect(note).toHaveAttribute("aria-invalid", "true");
  await expect(amount).toHaveValue("1,5");
  await expect(lotChoice).toHaveText("Fixture closed container");
  await note.fill("");
  await save.click();
  await expect(receipt).toBeHidden();
  await expect(page.getByRole("button", { name: `Record arrival for ${name}`, exact: true })).toBeHidden();
  const purchase = await expectOneReceipt(page, path, name, "+1.5 l");
  await expect(purchase.getByText("Lot Fixture closed container", { exact: true })).toBeVisible();
});


const [shelfA, shelfB] = E2E_RECEIPT_SHELVES;
const receiptDestinations = [
  { title: "the reviewed shelf", initialShelf: shelfA, newDefault: shelfB, expectShelf: shelfA },
  { title: "reviewed empty storage", initialShelf: undefined, newDefault: shelfB, expectShelf: undefined },
  { title: "an explicitly selected shelf", initialShelf: shelfA, newDefault: "No fixed place", expectShelf: shelfB, selectShelf: shelfB },
  { title: "an explicitly unassigned destination", initialShelf: shelfA, newDefault: shelfB, expectShelf: undefined, selectShelf: "No storage place" },
];

for (const { title, initialShelf, newDefault, expectShelf, selectShelf } of receiptDestinations) {
  test(`an open receipt keeps ${title} when the usual shelf changes`, async ({ page }) => {
    const name = `Receipt location fixture ${Date.now()}`;
    const path = await createSuggestion(page, name, "1", "3", false, initialShelf);
    await page.goto(shoppingPath);
    await page.getByRole("button", { name: `Record arrival for ${name}`, exact: true }).click();
    const receipt = page.getByRole("dialog", { name: `Record arrival for ${name}`, exact: true });
    const amount = receipt.getByRole("textbox", { name: /^How much arrived/ });
    await amount.fill("3");
    const details = receipt.locator("summary").filter({ hasText: "Receipt details" });
    if (selectShelf) {
      await details.press("Enter");
      await receipt.getByRole("combobox", { name: "Where it went", exact: true }).click();
      await page.getByRole("option", { name: selectShelf, exact: true }).click();
      await details.press("Enter");
    }
    const displayedStorage = expectShelf ? `Storage: ${expectShelf}` : "No storage place set";
    await expect(details).toContainText(displayedStorage);

    const other = await page.context().newPage();
    try {
      await disableServiceWorkerRegistration(other);
      await other.goto(`${path}?edit=1`);
      const supply = other.getByRole("dialog", { name: "Supply", exact: true });
      const storage = supply.getByRole("combobox", { name: "Where it lives", exact: true });
      await storage.click();
      await other.getByRole("option", { name: new RegExp(`^${newDefault}`) }).click();
      await supply.getByRole("button", { name: "Save changes", exact: true }).click();
      await expect(other.getByText("Item saved", { exact: true })).toBeVisible();
    } finally {
      await other.close();
    }

    await expect(details).toContainText(displayedStorage);
    await expect(amount).toHaveValue("3");
    await receipt.getByRole("button", { name: "Record receipt", exact: true }).press("Enter");
    await expect(receipt).toBeHidden();
    const purchase = await expectOneReceipt(page, path, name, "+3 pcs");
    for (const shelf of E2E_RECEIPT_SHELVES) {
      if (shelf === expectShelf) await expect(purchase).toContainText(shelf);
      else await expect(purchase).not.toContainText(shelf);
    }
  });
}
