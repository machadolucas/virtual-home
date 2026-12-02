import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

async function openNewEquipment(page: Page) {
  await page.getByRole("link", { name: "Add equipment", exact: true }).click();
  const record = page.getByRole("dialog", { name: "New equipment", exact: true });
  await expect(record).toBeVisible();
  return record;
}

test.beforeEach(async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", (route) => route.abort());
  await login(page, "lucas", { next: "/equipment" });
});

test("an appliance can be added from its name with the basic defaults", async ({ page }) => {
  const record = await openNewEquipment(page);
  const name = `Washing machine fixture ${Date.now()}`;
  const category = record.getByRole("combobox", { name: /^Category\s*\(required\)$/ });
  const location = record.getByRole("combobox", { name: "Location", exact: true });
  const additional = record.locator("summary").filter({ hasText: "Additional details" });
  const save = record.getByRole("button", { name: "Add the equipment", exact: true });

  await expect(record.getByRole("heading", { name: "New equipment", exact: true })).toHaveCount(1);
  await expect(record.getByRole("heading", { name: "Add equipment", exact: true })).toHaveCount(0);
  await expect(record.getByRole("link", { name: "Import from Home Assistant", exact: true }))
    .toHaveAttribute("href", "/settings/home-assistant#device-import");
  await expect(save).toHaveCount(1);
  await expect(record.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(1);
  await expect(category).toHaveText("Appliance");
  await expect(location).toHaveText("No location");
  await expect(record.getByRole("textbox", { name: "Manufacturer", exact: true })).toBeHidden();
  await expect(record.getByRole("button", { name: "Add a consumable", exact: true })).toBeHidden();
  await record.getByRole("textbox", { name: /^Name/ }).fill(name);
  for (const control of [category, location, record.locator("summary").filter({ hasText: "Manual or nameplate" }), additional, save]) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
  }
  await save.press("Enter");
  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const detail = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(detail.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(detail.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(detail.getByText("In service", { exact: true }).first()).toBeVisible();
  await expect(detail.getByText("No location recorded", { exact: true })).toBeVisible();
  await expect(detail.getByRole("heading", { name: "Recorded details", exact: true })).toHaveCount(0);
  await expect(detail.getByRole("heading", { name: "Quick access", exact: true })).toHaveCount(0);
  await expect(detail.getByText(/Not recorded|End of the line/i)).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "Edit details", exact: true })).toBeVisible();
  await expect(detail.getByRole("button", { name: "Add a close-up photo", exact: true })).toBeVisible();
  const lifecycle = detail.getByText("Replace or take out of service", { exact: true });
  const replace = detail.getByRole("button", { name: "Replace equipment", exact: true });
  const retire = detail.getByRole("button", { name: "Take out of service", exact: true });
  await expect(replace).toBeHidden();
  await lifecycle.press("Enter");
  await expect(replace).toBeVisible();
  await expect(retire).toBeVisible();
});

test("optional equipment details keep invalid input and survive closing the sheet", async ({ page }) => {
  const record = await openNewEquipment(page);
  const name = `Equipment with details ${Date.now()}`;
  const additional = record.locator("summary").filter({ hasText: "Additional details" });
  const save = record.getByRole("button", { name: "Add the equipment", exact: true });
  const manufacturer = record.getByRole("textbox", { name: "Manufacturer", exact: true });
  const price = record.getByRole("textbox", { name: "Purchase price", exact: true });
  const datePrecision = record.getByRole("combobox", { name: "Installation date", exact: true });
  await record.getByRole("textbox", { name: /^Name/ }).fill(name);
  await additional.press("Enter");
  await page.keyboard.press("Tab");
  await expect(manufacturer).toBeFocused();
  await manufacturer.fill("Fixture manufacturer");
  await price.fill("invalid price");
  await expect(price).toHaveAccessibleDescription(/That is not an amount/);
  await expect(save).toBeDisabled();
  await additional.press("Enter");
  await expect(additional).toContainText("Needs attention");
  await expect(price).toBeHidden();

  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(/\/equipment$/);
  const draft = page.getByText("1 unsaved draft", { exact: true });
  await draft.click();
  await page.getByRole("link", { name: "New equipment", exact: true }).click();
  await expect(record).toBeVisible();
  await additional.press("Enter");
  await expect(manufacturer).toHaveValue("Fixture manufacturer");
  await expect(price).toHaveValue("invalid price");
  await price.fill("249,50");
  await datePrecision.click();
  await page.getByRole("option", { name: "Month and year", exact: true }).click();
  await expect(record.getByLabel("Installed on", { exact: true })).toBeHidden();
  await record.getByRole("textbox", { name: "Installation year", exact: true }).fill("2022");
  await expect(save).toBeDisabled();
  await record.getByRole("combobox", { name: "Installation month", exact: true }).click();
  await page.getByRole("option", { name: "May", exact: true }).click();
  await additional.press("Enter");
  await expect(price).toBeHidden();
  await expect(save).toBeEnabled();
  await save.click();

  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const detail = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(detail.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(detail.getByText("Fixture manufacturer", { exact: true })).toBeVisible();
  await expect(detail.getByText("May 2022", { exact: true })).toBeVisible();
  await expect(detail.getByText("249.50 EUR", { exact: true })).toBeVisible();
  await expect(draft).toBeHidden();
});

test("an installation date conflict keeps the other details available for retry", async ({ page }) => {
  const create = await openNewEquipment(page);
  const name = `Date conflict fixture ${Date.now()}`;
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await record.getByRole("button", { name: "Edit details", exact: true }).click();
  const draftName = `${name} renamed`;
  const nameInput = record.getByRole("textbox", { name: /^Name/ });
  await nameInput.fill(draftName);
  const datePrecision = record.getByRole("combobox", { name: "Installation date", exact: true });
  await datePrecision.click();
  await page.getByRole("option", { name: "Year only", exact: true }).click();
  await record.getByRole("textbox", { name: "Installation year", exact: true }).fill("2022");

  const other = await page.context().newPage();
  try {
    await disableServiceWorkerRegistration(other);
    await other.route("**/api/events?view=activity", (route) => route.abort());
    await other.goto(`${path}?edit=1`);
    const concurrent = other.getByRole("dialog", { name: "Equipment", exact: true });
    await concurrent.getByRole("combobox", { name: "Installation date", exact: true }).click();
    await other.getByRole("option", { name: "Exact date", exact: true }).click();
    await concurrent.getByLabel("Installed on", { exact: true }).fill("2022-05-23");
    await concurrent.getByRole("group", { name: "Equipment form actions" })
      .getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(concurrent.getByText("2022-05-23", { exact: true })).toBeVisible();
  } finally {
    await other.close();
  }

  const save = record.getByRole("group", { name: "Equipment form actions" })
    .getByRole("button", { name: "Save changes", exact: true });
  await save.click();
  await expect(record.getByRole("alert")).toContainText("The installation date changed");
  await expect(record.getByText("Latest installation date: 2022-05-23", { exact: true })).toBeVisible();
  await expect(record.getByRole("textbox", { name: "Installation year", exact: true })).toHaveValue("2022");
  await expect(nameInput).toHaveValue(draftName);
  await expect(save).toBeDisabled();
  await record.getByRole("button", { name: "Use latest date", exact: true }).click();
  await expect(nameInput).toHaveValue(draftName);
  await expect(record.getByLabel("Installed on", { exact: true })).toHaveValue("2022-05-23");
  await save.click();
  await expect(record.getByRole("heading", { name: draftName, exact: true })).toBeVisible();
  await expect(record.getByText("2022-05-23", { exact: true })).toBeVisible();
});
