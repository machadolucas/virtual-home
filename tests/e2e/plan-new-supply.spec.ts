import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function startPlan(page: Page, title: string) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans" });
  await page.getByRole("link", { name: "New plan", exact: true }).press("Enter");
  const plan = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  await plan.getByLabel(/^What needs doing/).fill(title);
  await plan.getByRole("combobox", { name: /^What it is attached to/ }).press("Enter");
  const target = page.getByRole("searchbox", { name: "Search options", exact: true });
  await target.fill("Yard lamp");
  await target.press("Enter");
  await plan.getByRole("radiogroup", { name: "Starting point", exact: true }).getByRole("radio", { name: /^Start today/ }).check();
  await plan.locator("summary").filter({ hasText: "More plan details" }).press("Enter");
  const trigger = plan.getByRole("button", { name: "New supply", exact: true });
  await trigger.press("Enter");
  return { plan, trigger, dialog: page.getByRole("dialog", { name: "New supply for this work", exact: true }) };
}

async function loseFirstSave(page: Page) {
  let first = true;
  await page.route(url => url.pathname === "/plans/new", async route => {
    if (!first || route.request().method() !== "POST" || !route.request().headers()["next-action"]) return route.continue();
    first = false;
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
}

test("confirming a new measured supply keeps one catalog entry, the plan draft and zero stock", async ({ page }) => {
  const name = `Synthetic cleaner ${Date.now()}`;
  const title = `Clean equipment ${Date.now()}`;
  const { plan, trigger, dialog } = await startPlan(page, title);
  const input = dialog.getByRole("textbox", { name: /^Supply name/ });
  await expect(input).toBeFocused();
  await input.fill(`Discarded ${name}`);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await expect(input).toBeEmpty();
  await input.fill(name);
  const qty = dialog.getByRole("textbox", { name: "Expected quantity for this work", exact: true });
  await qty.fill("0,625");
  await expect(dialog.getByRole("alert")).toContainText("whole number of pieces");
  await dialog.getByRole("combobox", { name: "Unit", exact: true }).selectOption("l");
  await loseFirstSave(page);
  await qty.press("Enter");
  const confirm = dialog.getByRole("button", { name: "Confirm saved supply", exact: true });
  await expect(confirm).toBeVisible();
  await expect(input).toBeDisabled();
  await expect(qty).toHaveValue("0,625");
  await confirm.press("Enter");

  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(plan.getByLabel(/^What needs doing/)).toHaveValue(title);
  await expect(plan.getByRole("textbox", { name: `Quantity of ${name}, in l` })).toHaveValue("0.625");
  await plan.getByRole("button", { name: "Create the plan", exact: true }).press("Enter");
  const saved = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(saved.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(saved.getByRole("listitem").filter({ hasText: name })).toContainText("0.625 l · 0 l in stock");

  await page.goto(`/supplies?q=${encodeURIComponent(name)}`);
  const item = page.getByRole("main").getByRole("link", { name: new RegExp(name) });
  await expect(item).toHaveCount(1);
  await item.press("Enter");
  await expect(page.getByRole("heading", { name: "Nothing has moved yet", exact: true })).toBeVisible();
});

test("a confirmed change after a lost reply lets the member return and start a fresh supply", async ({ page, context }) => {
  const name = `Archived label ${Date.now()}`;
  const title = `Discard plan ${Date.now()}`;
  const { plan, trigger, dialog } = await startPlan(page, title);
  const input = dialog.getByRole("textbox", { name: /^Supply name/ });
  await input.fill(name);
  await loseFirstSave(page);
  await input.press("Enter");
  const confirm = dialog.getByRole("button", { name: "Confirm saved supply", exact: true });
  await expect(confirm).toBeVisible();
  const other = await context.newPage();
  await other.goto(`/supplies?q=${encodeURIComponent(name)}`);
  await other.getByRole("main").getByRole("link", { name: new RegExp(name) }).press("Enter");
  await other.getByRole("button", { name: "Archive this item", exact: true }).press("Enter");
  await other.getByRole("button", { name: "Archive it", exact: true }).press("Enter");
  await expect(other.getByRole("dialog", { name: "Supply", exact: true }).getByText("Archived", { exact: true })).toBeVisible();
  await other.close();

  await confirm.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("no longer available");
  await expect(confirm).toBeHidden();
  await dialog.getByRole("button", { name: "Back to work", exact: true }).press("Enter");
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await expect(input).toBeEmpty();
  const replacement = `Replacement ${name}`;
  await input.fill(replacement);
  await input.press("Enter");
  await expect(plan.getByRole("textbox", { name: `Quantity of ${replacement}, in pcs` })).toHaveValue("1");
  page.once("dialog", alert => alert.accept());
  await plan.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/plans$/);
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(0);
  await page.goto(`/supplies?q=${encodeURIComponent(replacement)}`);
  const catalog = page.getByRole("main").getByRole("link", { name: new RegExp(replacement) });
  await expect(catalog).toHaveCount(1);
  await expect(catalog).toContainText("0 pcs");
});
