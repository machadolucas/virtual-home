import { expect, test } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("Add work keeps a one-time draft and opens the task on its chosen date", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const origin = "/today?queue=attention&scope=mine";
  await login(page, "lucas", { next: origin });
  const add = page.getByRole("link", { name: "Add work", exact: true });
  await add.click();

  const editor = page.getByRole("dialog", { name: "Add work", exact: true });
  const name = editor.getByLabel(/^What needs doing/);
  const target = editor.getByRole("combobox", { name: /^What it is attached to/ });
  const date = editor.getByLabel(/^Due date/);
  const save = editor.getByRole("button", { name: "Create task", exact: true });
  const options = editor.getByRole("button", { name: "Repeat or add details", exact: true });
  const title = `One-time fixture ${info.project.name} ${Date.now()}`;
  const due = addDaysLocal(localDateOf(Date.now(), "Europe/Helsinki"), 2);
  await expect(editor.getByRole("radio")).toHaveCount(0);
  await expect(name).toBeVisible();
  await expect(date).toBeVisible();
  await expect(editor.getByLabel("Notes", { exact: true })).toBeHidden();
  await expect(editor.getByRole("combobox")).toHaveCount(1);
  await name.fill(title);
  await expect(save).toBeDisabled();
  await expect(save).toHaveAccessibleDescription(/Choose equipment/);
  await target.click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await date.fill(due);

  await editor.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname + url.search === origin);
  await add.press("Enter");
  await expect(name).toHaveValue(title);
  await expect(target).toContainText("Yard lamp");
  await expect(date).toHaveValue(due);

  await options.press("Enter");
  await editor.getByRole("radio", { name: /^A set time after/ }).check();
  await expect(editor.getByRole("radiogroup", { name: "Starting point" }).getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(editor.getByRole("heading", { name: "Next three dates" })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Create the plan" })).toBeDisabled();
  await editor.getByRole("radio", { name: /^I know the exact date/ }).check();
  const baseline = editor.getByLabel(/^Date(?:\s*\(required\))?$/);
  await expect(baseline).toHaveValue("");
  await baseline.fill("2025-02-14");
  await expect(editor.getByRole("heading", { name: "Next three dates" })).toBeVisible();
  await editor.getByRole("radio", { name: /^Once only/ }).check();
  await expect(date).toHaveValue(due);
  const note = "Take the spare bulb";
  await editor.getByLabel("Notes", { exact: true }).fill(note);
  await options.click();

  await name.press("Enter");
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(task.getByText(note, { exact: true })).toBeVisible();
  await expect(task.locator("dd").filter({ hasText: formatDate(due) }).first()).toBeVisible();
  await task.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname + url.search === origin);
  await page.goto("/today");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(1);
});

test("a direct Add work link can cancel to Today or save a recurring plan for later setup", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/tasks/new" });
  const editor = page.getByRole("dialog", { name: "Add work", exact: true });
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page).toHaveURL(/\/today$/);
  await page.goto("/tasks/new");
  const title = `Recurring fixture ${info.project.name} ${Date.now()}`;
  await editor.getByLabel(/^What needs doing/).fill(title);
  await editor.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await editor.getByRole("button", { name: "Repeat or add details", exact: true }).click();
  await editor.getByRole("radio", { name: /^A set time after/ }).check();
  await editor.getByRole("radio", { name: /^Ask me later/ }).check();
  await editor.getByRole("button", { name: "Create the plan", exact: true }).click();
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(plan.getByText("None — the plan is waiting for a starting point.", { exact: true })).toBeVisible();
});

test("add one-time work for the whole property from Today", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/today" });
  await page.getByRole("link", { name: "Add work", exact: true }).press("Enter");
  const editor = page.getByRole("dialog", { name: "Add work", exact: true });
  const title = `Inspect perimeter ${info.project.name} ${Date.now()}`;
  await editor.getByLabel(/^What needs doing/).fill(title);
  await editor.getByRole("combobox", { name: /^What it is attached to/ }).press("Enter");
  await page.getByRole("option", { name: /^Whole property\b/ }).click();
  await editor.getByLabel(/^Due date/).fill(addDaysLocal(localDateOf(Date.now(), "Europe/Helsinki"), 2));
  await editor.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(task.getByText("Whole property", { exact: true }).first()).toBeVisible();
});
