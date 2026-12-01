import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("a household member can start a project with just its name", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/projects/new" });
  const sheet = page.getByRole("dialog", { name: "New project", exact: true });
  await expect(sheet.getByRole("heading", { name: "New project", exact: true })).toHaveCount(1);
  const form = sheet.locator("form");
  await expect(form.getByRole("textbox")).toHaveCount(1);
  await expect(form.getByRole("combobox")).toHaveCount(0);
  const details = form.getByRole("button", { name: /^Project details/ });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(details).toContainText("Renovation · Idea");

  const name = `Simple project fixture ${info.project.name} ${Date.now()}`;
  await form.getByLabel(/^Name/).fill(name);
  await form.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Project type", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Notes", exact: true })).toBeVisible();
  await page.goto("/projects");
  const project = page.getByRole("link", { name, exact: true });
  await expect(project).toContainText("Renovation");
  await expect(project).toContainText("Idea");
  await expect(project).not.toContainText(/Budget|0 links|0 files/);
  await project.press("Enter");
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
});

test("project costs keep malformed amounts in their own fields until corrected", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/projects/new" });
  const name = `Project cost fixture ${info.project.name} ${Date.now()}`;
  await page.getByLabel(/^Name/).fill(name);
  const details = page.getByRole("button", { name: /^Project details/ });
  await details.press("Enter");
  await expect(details).toHaveAttribute("aria-expanded", "true");
  const budget = page.getByRole("textbox", { name: "Budget", exact: true });
  const actual = page.getByRole("textbox", { name: "Actual cost", exact: true });
  const create = page.getByRole("button", { name: "Create project", exact: true });

  await budget.fill("1 23,50");
  await expect(budget).toHaveAccessibleDescription(/not an amount/);
  await expect(create).toBeDisabled();
  await budget.fill("1 234,50");
  await actual.fill("12,9000");
  await expect(actual).toHaveValue("12,9000");
  await expect(actual).toHaveAttribute("aria-invalid", "true");
  await expect(actual).toHaveAccessibleDescription(/not an amount/);
  await expect(budget).not.toHaveAttribute("aria-invalid", "true");
  await expect(create).toBeDisabled();

  await details.click();
  await expect(actual).toBeHidden();
  await expect(create).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "Open Project details" })).toBeVisible();
  await details.click();
  await expect(actual).toHaveValue("12,9000");
  await expect(budget).toHaveValue("1 234,50");
  await actual.fill("12,90");

  const ended = page.getByLabel("Ended on", { exact: true });
  await ended.fill("2025-02-14");
  await details.click();
  await create.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(ended).toHaveValue("2025-02-14");
  await expect(page.getByRole("alert").filter({ hasText: "Enter a start date" }).first()).toBeVisible();
  await page.getByLabel("Started on", { exact: true }).fill("2025-02-01");
  await details.click();
  await create.click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await page.reload();
  await expect(budget).toHaveValue("1234.50");
  await expect(actual).toHaveValue("12.90");
  await expect(ended).toHaveValue("2025-02-14");
});
