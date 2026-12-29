import { expect, test } from "@playwright/test";
import { addDaysLocal } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
import { haFixtureKey, login, nextClientIp } from "./fixtures";

test("selects search without changing the committed value and keep keyboard focus orderly", async ({
  page,
}) => {
  page.setDefaultTimeout(10_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/settings/household" });

  const timezone = page.getByRole("combobox", { name: /^Time zone/ });
  await expect(timezone).toHaveAttribute("aria-expanded", "false");
  await timezone.click();

  const search = page.getByRole("searchbox", { name: "Search options", exact: true });
  await expect(search).toBeFocused();
  await expect(page.getByRole("listbox", { name: "Options", exact: true })).toBeVisible();

  const original = await timezone.textContent();
  await search.fill("Honolulú   pacific");
  await expect(page.getByRole("option", { name: "Pacific/Honolulu", exact: true })).toBeVisible();
  await expect(timezone).toHaveText(original ?? "");
  await search.fill("Pacific/Honolulu");
  await expect(page.getByRole("option", { name: "Pacific/Honolulu", exact: true })).toBeVisible();
  await expect(timezone).toHaveText(original ?? "");

  await search.press("Escape");
  await expect(search).toBeHidden();
  await expect(timezone).toBeFocused();
  await expect(timezone).toHaveText(original ?? "");

  // Printable typing on the trigger opens the search and seeds it, while Space opens it blank.
  await timezone.press("P");
  await expect(search).toHaveValue("P");
  await search.fill("definitely-not-a-time-zone");
  await expect(page.getByText("No matching options", { exact: true })).toBeVisible();
  await search.press("Escape");
  await timezone.press("Space");
  await expect(search).toHaveValue("");

  await search.fill("Pacific/Honolulu");
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(timezone).toHaveText("Pacific/Honolulu");

  // Tab closes the portalled list and advances within the settings form.
  await timezone.press("Space");
  await search.press("Tab");
  await expect(search).toBeHidden();
  await expect(page.getByLabel(/^Delivery time/)).toBeFocused();
});

test("New plan searches equipment codes and offers a named target without choosing a schedule", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans/new" });
  const editor = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  const name = editor.getByLabel(/^What needs doing/);
  const target = editor.getByRole("combobox", { name: /^What it is attached to/ });
  const key = haFixtureKey(info.project.name);
  const code = `AX-23-${key}`;
  const unit = `Test ${key} air cleaner`;
  await target.press("Space");
  const search = page.getByRole("searchbox", { name: "Search options", exact: true });
  await search.fill(`cleaner ${code}`);
  const result = page.getByRole("option").filter({ has: page.getByText(unit, { exact: true }) });
  await expect(result).toContainText(code);
  await expect(result).not.toContainText(`SN-804-${key}`);
  await search.press("Escape");
  await expect(target).toContainText("Choose equipment");
  const use = editor.getByRole("button", { name: `Use ${unit}`, exact: true });
  await name.fill(`Inspect ${unit} and Yard lamp`);
  await expect(use).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Use Yard lamp", exact: true })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Whole property", exact: true })).toHaveCount(0);

  const title = `Inspect ${unit} every 3 months`;
  await name.fill(title);
  await expect(use).toBeVisible();
  await expect(target).toContainText("Choose equipment");
  const every = editor.getByRole("spinbutton", { name: /^Every/ });
  const original = await every.inputValue();
  await use.click();
  await expect(target).toBeFocused();
  await expect(target).toHaveText(unit);
  await expect(name).toHaveValue(title);
  await expect(every).toHaveValue(original);
  await editor.getByRole("button", { name: "Repeat every 3 months", exact: true }).click();
  await expect(every).toHaveValue("3");
  await expect(editor.getByRole("radiogroup", { name: "Starting point" }).getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Create the plan" })).toBeDisabled();
  await name.fill("Inspect Yard lamp");
  await expect(target).toHaveText(unit);
  await expect(editor.getByRole("button", { name: "Use Yard lamp", exact: true })).toHaveCount(0);
});

test("Add work offers an exact target without changing the picker or the deadline", async ({ page }, info) => {
  page.setDefaultTimeout(10_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/today" });
  const start = page.getByRole("link", { name: "Add work", exact: true });
  await start.click();
  const editor = page.getByRole("dialog", { name: "Add work", exact: true });
  const name = editor.getByLabel(/^What needs doing/);
  const target = editor.getByRole("combobox", { name: /^What it is attached to/ });
  const date = editor.getByLabel(/^Due date/);
  await expect(name).toBeFocused();
  const today = await date.inputValue();
  const tomorrow = addDaysLocal(today, 1);
  const week = addDaysLocal(today, 7);
  const next = editor.getByRole("button", { name: "Tomorrow", exact: true });
  await next.click();
  await expect(date).toHaveValue(tomorrow);
  await editor.getByRole("button", { name: "Close", exact: true }).click();
  await start.click();
  await expect(date).toHaveValue(tomorrow);
  const use = editor.getByRole("button", { name: "Use Yard lamp", exact: true });
  await name.fill("Inspect Yard lamp and Eave spot");
  await expect(use).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Use Eave spot" })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Whole property" })).toBeVisible();
  const title = `Inspect Yard lamp ${info.project.name} every 3 months`;
  await name.fill(title);
  await expect(use).toBeVisible();
  await expect(target).toContainText("Choose equipment");
  await expect(editor.getByRole("button", { name: "Create task" })).toBeDisabled();
  await info.attach("add-work-shortcuts", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await use.click();
  await expect(target).toBeFocused();
  await expect(target).toContainText("Yard lamp");
  await expect(name).toHaveValue(title);
  await editor.getByRole("button", { name: /^Repeat every 3 months/ }).click();
  const first = editor.getByLabel(/^First task due on/);
  await expect(first).toHaveValue(tomorrow);
  await editor.getByRole("button", { name: "In a week", exact: true }).click();
  await expect(first).toHaveValue(week);
  await editor.getByRole("button", { name: "Undo repeat" }).click();
  await expect(date).toHaveValue(week);
  await name.fill("Inspect Eave spot");
  await expect(target).toContainText("Yard lamp");
  await expect(editor.getByRole("button", { name: "Use Eave spot" })).toHaveCount(0);
  const finalTitle = `Inspect Yard lamp ${info.project.name}`;
  await name.fill(finalTitle);
  await editor.getByRole("button", { name: "Create task" }).click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: finalTitle, exact: true })).toBeVisible();
  await expect(task.locator("dd").filter({ hasText: formatDate(week) }).first()).toBeVisible();
  await expect(task.getByText("Yard lamp", { exact: true }).first()).toBeVisible();
  await task.getByRole("button", { name: "Close", exact: true }).click();
  await start.click();
  await editor.getByRole("button", { name: "Whole property", exact: true }).click();
  await expect(target).toHaveText("Whole property");
  await expect(date).toHaveValue(today);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
