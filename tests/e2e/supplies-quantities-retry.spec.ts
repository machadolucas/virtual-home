import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

async function addItem(page: Page, name: string) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", (route) => route.abort());
  await login(page, "lucas", { next: "/supplies/new" });
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;
  await page.goto(path);
  return path;
}

test("reorder fields retain invalid text and save grouped amounts or an explicit clear", async ({ page }, info) => {
  const name = `Reorder fixture ${info.project.name} ${Date.now()}`;
  const path = await addItem(page, name);
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  await supply.getByRole("link", { name: "Edit details", exact: true }).click();
  const threshold = supply.getByRole("textbox", { name: "Reorder threshold", exact: true });
  const target = supply.getByRole("textbox", { name: "Reorder target", exact: true });
  const save = supply.getByRole("button", { name: "Save changes", exact: true });

  const leadTime = supply.getByRole("textbox", { name: "Lead time", exact: true });
  await leadTime.fill("2,5");
  await expect(leadTime).toHaveAccessibleDescription(/whole number of days/);
  await expect(save).toBeDisabled();
  await leadTime.fill("0");
  await threshold.fill("1 00");
  await expect(threshold).toHaveAccessibleDescription(/Enter a valid quantity/);
  await expect(threshold).toHaveValue("1 00");
  await expect(save).toBeDisabled();
  await threshold.fill("1\u00a0000");
  await target.fill("2,");
  await expect(target).toHaveAccessibleDescription(/Enter a valid quantity/);
  await expect(save).toBeDisabled();
  await target.fill("900");
  await expect(target).toHaveAccessibleDescription(/at least the reorder threshold/);
  await expect(save).toBeDisabled();
  await target.fill("2\u202f000");
  await save.click();
  await expect(page.getByText("Item saved", { exact: true })).toBeVisible();
  await page.goto("/supplies/shopping");
  const buying = page.getByRole("listitem").filter({ has: page.getByRole("link", { name, exact: true }) });
  await expect(buying.getByText("2000 pcs", { exact: true })).toBeVisible();

  await page.goto(`${path}?edit=1`);
  await expect(threshold).toHaveValue("1000");
  await expect(target).toHaveValue("2000");
  await threshold.fill("");
  await target.fill("");
  await save.click();
  await expect(page.getByText("Item saved", { exact: true })).toBeVisible();
  await page.goto("/supplies/shopping");
  await expect(buying).toHaveCount(0);
});

test("a supplier survives a lost save response and retry without a duplicate", async ({ page }, info) => {
  const path = await addItem(page, `Supplier fixture ${info.project.name} ${Date.now()}`);
  const label = "Fixture supplier";
  const openAdd = page.getByRole("button", { name: "Add a supplier", exact: true });
  const dialog = page.getByRole("dialog", { name: "Add a supplier", exact: true });
  const name = dialog.getByRole("textbox", { name: /^Supplier(?:\s*\(required\))?$/ });
  const pack = dialog.getByRole("textbox", { name: "Pack size", exact: true });
  const add = dialog.getByRole("button", { name: "Add", exact: true });
  await openAdd.click();
  await name.fill(label);
  await dialog.getByRole("checkbox", { name: "This is where I usually buy it" }).check();
  await pack.fill("1 20");
  await expect(pack).toHaveAccessibleDescription(/Enter a valid quantity/);
  await expect(add).toBeDisabled();
  await pack.fill("1 200");

  let dropped = false;
  await page.route((url) => url.pathname === path, async (route) => {
    const request = route.request();
    if (dropped || request.method() !== "POST" || !request.headers()["next-action"]) {
      await route.continue();
      return;
    }
    dropped = true;
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort();
  });
  await add.click();
  await expect(dialog.getByRole("alert")).toContainText("retry to confirm the save");
  await expect(name).toHaveValue(label);
  await expect(pack).toHaveValue("1 200");

  await expect(name).toBeDisabled();
  await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
  await openAdd.click();
  await expect(name).toHaveValue(label);
  await expect(name).toBeDisabled();

  const observer = await page.context().newPage();
  try {
    await disableServiceWorkerRegistration(observer);
    await observer.goto(path);
    await expect(observer.getByText(label, { exact: true })).toHaveCount(1);
    await expect(observer.getByText("pack of 1200 pcs", { exact: true })).toBeVisible();
  } finally {
    await observer.close();
  }

  await dialog.getByRole("button", { name: "Confirm previous save" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(label, { exact: true })).toHaveCount(1);
  await openAdd.click();
  await expect(name).toHaveValue("");
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  await name.fill("Second fixture supplier");
  await pack.fill("");
  await add.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Second fixture supplier", { exact: true })).toBeVisible();
  await expect(page.getByText(label, { exact: true })).toHaveCount(1);
});
