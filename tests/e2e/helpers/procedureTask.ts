import { expect, type Page } from "@playwright/test";
import { login } from "../fixtures";

export async function openGaugeTask(page: Page, title: string) {
  await publishGaugeProcedure(page, title);
  return openProcedureTask(page, title);
}

export async function publishGaugeProcedure(page: Page, title: string) {
  await login(page, "lucas", { next: "/procedures" });
  await page.getByRole("button", { name: "New procedure", exact: true }).click();
  await page.getByRole("dialog").getByLabel(/^Title/).fill(title);
  await page.getByRole("button", { name: "Create procedure", exact: true }).click();
  await page.getByRole("button", { name: "Add a step", exact: true }).click();
  await page.getByRole("textbox", { name: "Step 1 title", exact: true }).fill("Check the gauge");
  await page.getByRole("button", { name: "Add a check", exact: true }).first().click();
  await page.getByRole("textbox", { name: "Checks for step 1 item 1", exact: true }).fill("Gauge");
  await page.getByRole("combobox", { name: "Value required for Checks for step 1 item 1", exact: true }).click();
  await page.getByRole("option", { name: "A number", exact: true }).click();
  await page.getByRole("button", { name: "Add a step", exact: true }).click();
  await page.getByRole("textbox", { name: "Step 2 title", exact: true }).fill("Check the cover");
  await page.getByRole("button", { name: "Save procedure", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit procedure", exact: true })).toBeVisible();
  return new URL(page.url()).pathname;
}

export async function openProcedureTask(page: Page, title: string) {
  await page.goto("/plans/new");
  await page.getByLabel(/^What needs doing/).fill(title);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.locator("summary").filter({ hasText: "More plan details" }).press("Enter");
  await page.getByRole("combobox", { name: "Instructions", exact: true }).click();
  await page.getByRole("option", { name: `${title} v1`, exact: true }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true })
    .locator('a[href^="/tasks/"]:visible').first().click();
  await expect(page.getByRole("dialog", { name: "Task", exact: true })).toBeVisible();
  return new URL(page.url()).pathname;
}
