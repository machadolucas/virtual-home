import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("a household member can start a project with just its name", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/projects/new" });
  const sheet = page.getByRole("dialog", { name: "New project", exact: true });
  await expect(sheet.getByRole("heading", { level: 1, name: "New project", exact: true })).toHaveCount(1);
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
  const record = page.getByRole("dialog", { name: "Project", exact: true });
  await expect(record.locator("form")).toHaveCount(0);
  await expect(record.getByRole("heading", { name: /Timeline|Linked records|Photos and documents/ })).toHaveCount(0);
  await expect(record.getByText(/Budget|Actual/)).toHaveCount(0);
  await expect(record.getByRole("link", { name: "Show in house" })).toHaveCount(0);
  await expect(record.getByRole("button", { name: "Delete project" })).toHaveCount(0);
  await expect(record.getByRole("button", { name: "Edit project" })).toBeVisible();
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
  await page.getByRole("button", { name: "Edit project", exact: true }).click();
  await expect(budget).toHaveValue("1234.50");
  await expect(actual).toHaveValue("12.90");
  await expect(ended).toHaveValue("2025-02-14");
});

test("reading a project preserves its edit from filtered search and its files after deletion", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/projects/new" });
  const title = `Project reading fixture ${info.project.name} ${Date.now()}`;
  await page.getByLabel(/^Name/).fill(title);
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Project", exact: true });
  await expect(record.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const origin = `/search?${new URLSearchParams({ q: title, kind: "projects", page: "1" })}`;
  await page.goto(origin);
  const match = page.getByRole("link").filter({ hasText: title });
  await match.press("Enter");
  const edit = record.getByRole("button", { name: "Edit project", exact: true });
  await edit.press("Enter");
  await expect(record.getByLabel(/^Name/)).toBeFocused();
  const notes = record.getByLabel("Notes", { exact: true });
  await notes.fill("Keep the original paint sample.");
  const close = record.getByRole("button", { name: "Close", exact: true });
  await close.click();
  await expect(page).toHaveURL(url => url.pathname + url.search === origin);
  await match.press("Enter");
  await expect(notes).toHaveValue("Keep the original paint sample.");
  await record.getByLabel("Budget", { exact: true }).fill("0");
  await record.getByLabel("Actual cost", { exact: true }).fill("0");
  await record.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(record.getByText("Budget 0,00 € · Actual 0,00 € · On budget", { exact: true })).toBeVisible();
  await expect(record.getByText("Keep the original paint sample.", { exact: true })).toBeVisible();
  await expect(record.locator("form")).toHaveCount(0);

  await edit.click();
  await notes.fill("Discard this change.");
  const discard = record.getByRole("button", { name: "Discard changes", exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await discard.click();
  await expect(notes).toHaveValue("Discard this change.");
  page.once("dialog", dialog => dialog.accept());
  await discard.click();
  await expect(edit).toBeFocused();
  await expect(record.getByText("Keep the original paint sample.", { exact: true })).toBeVisible();

  await record.getByRole("button", { name: "Attach file", exact: true }).click();
  const filename = `${title}.pdf`;
  await record.getByRole("combobox", { name: "Attach as", exact: true }).click();
  await page.getByRole("option", { name: "Document", exact: true }).click();
  await record.getByLabel("File", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([title]),
  });
  const file = record.getByRole("link", { name: filename, exact: true });
  await expect(file).toBeVisible();
  await record.getByRole("button", { name: "Done attaching" }).click();
  await expect(record.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
  await file.press("Enter");
  const document = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(document.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const fileUrl = page.url();
  await document.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname + url.search === origin);
  await match.press("Enter");
  await edit.click();
  await notes.fill("Unsaved text on the project being deleted.");
  await record.getByRole("button", { name: "Delete project", exact: true }).click();
  await expect(record.getByText(/Its links and attached files are unlinked/)).toBeVisible();
  await record.getByRole("button", { name: "Keep", exact: true }).click();
  await record.getByRole("button", { name: "Delete project", exact: true }).click();
  await record.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(0);
  await expect(page.getByText("1 unsaved draft", { exact: true })).toHaveCount(0);
  await page.goto(fileUrl);
  await expect(document.getByRole("heading", { name: filename, exact: true })).toBeVisible();
});
