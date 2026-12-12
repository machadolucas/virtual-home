import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { formatDate } from "@/features/maintenance/dueDate";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("keep two page-specific schedule drafts and save the third page’s recurring work without creating instructions", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const filename = `Inlet care ${info.project.name} ${Date.now()}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf",
    buffer: syntheticPdf([`Inspect the outside cover.\n${filename}`, "If a seal leaks, stop and inspect.", "Every 3 months, clean the inlet filter."]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(reader.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const file = new URL(page.url()).pathname;
  const fileId = file.split("/").at(-1)!;
  await reader.getByRole("combobox", { name: "Equipment or project", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search options" }).fill("Yard lamp");
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await reader.getByRole("button", { name: "Link file", exact: true }).click();
  await expect(reader.getByRole("region", { name: "Linked records" }).getByRole("link", { name: "Yard lamp" })).toBeVisible();

  await reader.getByRole("button", { name: "Edit document details", exact: true }).click();
  const documentTitle = reader.getByRole("textbox", { name: "Title", exact: true });
  await documentTitle.fill("Unfinished guide title");
  const start = reader.getByRole("link", { name: "Schedule maintenance from this page", exact: true });
  const draft = (n: number) => page.getByRole("dialog", { name: `Schedule from ${filename} · page ${n}`, exact: true });
  const title = (n: number) => draft(n).getByLabel(/^What needs doing/);
  const every = (n: number) => draft(n).getByRole("spinbutton", { name: /^Every/ });
  await start.press("Enter");
  await title(1).fill("Inspect the outside cover");
  await every(1).fill("12");
  await draft(1).getByRole("link", { name: `${filename} · page 1` }).press("Enter");
  await expect(reader.getByText("Page 1 / 3", { exact: true })).toBeVisible();

  async function turn(button: "Next" | "Previous", n: number) {
    await reader.getByRole("button", { name: button, exact: true }).press("Enter");
    await expect(reader.getByText(`Page ${n} / 3`, { exact: true })).toBeVisible();
  }
  await turn("Next", 2);
  await turn("Next", 3);
  const third = new URLSearchParams({ filePage: `${fileId}:3` });
  await expect(start).toHaveAttribute("href", `/plans/new?${third}`);
  await start.press("Enter");
  await expect(title(3)).toBeEmpty();
  await expect(every(3)).toBeEmpty();
  const target = draft(3).getByRole("combobox", { name: /^Where the work applies/ });
  await expect(target).toHaveText("Yard lamp");
  await expect(target).toHaveAccessibleDescription(/Selected from this file/);
  const save = draft(3).getByRole("button", { name: "Create schedule", exact: true });
  await title(3).fill("Clean the inlet filter");
  await draft(3).getByRole("radio", { name: /^Start today/ }).check();
  await expect(save).toBeDisabled();
  await every(3).fill("3");
  await draft(3).getByRole("link", { name: `${filename} · page 3` }).press("Enter");
  await expect(reader.getByText("Page 3 / 3", { exact: true })).toBeVisible();
  await reader.getByRole("button", { name: "Back to schedule draft", exact: true }).press("Enter");
  await expect(every(3)).toHaveValue("3");
  await expect(draft(3).getByRole("combobox", { name: /^Unit/ })).toHaveText("months");
  await page.goBack();
  await expect(reader.getByText("Page 3 / 3", { exact: true })).toBeVisible();

  await turn("Previous", 2);
  await turn("Previous", 1);
  await start.press("Enter");
  await expect(title(1)).toHaveValue("Inspect the outside cover");
  await expect(every(1)).toHaveValue("12");
  await page.goBack();
  await turn("Next", 2);
  await turn("Next", 3);
  await start.press("Enter");
  await expect(title(3)).toHaveValue("Clean the inlet filter");
  await expect(every(3)).toHaveValue("3");
  await expect(target).toHaveText("Yard lamp");
  await expect(draft(3).getByRole("radio", { name: /^Start today/ })).toBeChecked();
  const confirmed: string[] = [];
  await page.route(url => url.pathname === "/plans/new", async route => {
    const req = route.request();
    const body = req.postData();
    if (!req.headers()["next-action"] || !body?.includes('"sourceFile"')) return route.continue();
    confirmed.push(body);
    if (confirmed.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await save.press("Enter");
  await draft(3).getByRole("button", { name: "Confirm original schedule", exact: true }).press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: "Clean the inlet filter", exact: true })).toBeVisible();
  expect(confirmed).toHaveLength(2);
  expect(confirmed[0]).toContain('"expectedLinkedEquipmentId"');
  expect(confirmed[1]).toBe(confirmed[0]);
  await expect(plan.locator(`a[href="${file}?page=3"]`)).toBeVisible();
  await expect(plan.getByText("None. A starting point from setup is not a completion.", { exact: true })).toBeVisible();
  await plan.locator('a[href^="/tasks/"]:visible').first().press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.locator(`a[href="${file}?page=3"]`).press("Enter");
  await expect(reader.getByText("Page 3 / 3", { exact: true })).toBeVisible();
  await expect(reader.getByRole("region", { name: "Instructions using this file" })).toHaveCount(0);
  const schedule = reader.getByRole("region", { name: "Schedules using this file" })
    .getByRole("link", { name: /Clean the inlet filter/ });
  await expect(schedule).toContainText("Yard lamp");
  await expect(schedule).toContainText("Page 3");
  await expect(schedule).toContainText("Active");
  await expect(documentTitle).toHaveValue("Unfinished guide title");
  await reader.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(url => url.pathname === "/documents" && url.searchParams.get("category") === "manuals");

  // A new visit gets its own request ID, but must not silently double the reminders.
  await page.goto(`/plans/new?${third}`);
  await title(3).fill("Clean the inlet filter");
  await every(3).fill("3");
  await draft(3).getByRole("radio", { name: /^Start today/ }).check();
  await save.press("Enter");
  await expect(draft(3).getByRole("link", { name: "Open existing schedule" })).toHaveAttribute("href", /^\/plans\/[^/]+$/);
  await expect(save).toBeDisabled();
  await every(3).fill("4");
  await expect(save).toBeEnabled();
  await expect(draft(3).getByRole("button", { name: "Create another schedule" })).toHaveCount(0);
  await every(3).fill("3");
  await draft(3).getByRole("button", { name: "Create another schedule" }).press("Enter");
  await expect(plan.getByRole("heading", { name: "Clean the inlet filter", exact: true })).toBeVisible();
});

test("a missing cited PDF page requires choosing a page that exists", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  const filename = `Short manual ${info.project.name} ${Date.now()}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf(["Only page", filename]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(reader.getByRole("heading", { name: filename })).toBeVisible();
  const source = new URL(page.url()).pathname;
  await page.goto(`${source}?page=7`);
  await expect(reader.getByText(/The reference points to page 7/)).toBeVisible();
  const link = reader.getByRole("link", { name: "Schedule maintenance from this page" });
  await expect(link).toHaveCount(0);
  await expect(reader.getByRole("button", { name: "Create instructions from this page" })).toHaveCount(0);
  await reader.getByRole("button", { name: "Use page 2" }).press("Enter");
  await expect(link).toBeVisible();
  await link.press("Enter");
  await expect(page.getByRole("link", { name: `${filename} · page 2` })).toHaveAttribute("href", `${source}?page=2`);
});

test("cite a photo as a whole file and reject a mixed creation link", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const stamp = Date.now();
  const filename = `Care label ${info.project.name} ${stamp}.png`;
  const color = (stamp % 0x1000000).toString(16).padStart(6, "0");
  const buffer = await sharp({ create: { width: 48, height: 24, channels: 3, background: `#${color}` } }).png().toBuffer();
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({ name: filename, mimeType: "image/png", buffer });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(reader.getByRole("heading", { name: filename })).toBeVisible();
  const file = new URL(page.url()).pathname;
  const start = reader.getByRole("link", { name: "Schedule maintenance from this file", exact: true });
  await start.press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename}`, exact: true });
  await expect(draft.getByRole("link", { name: filename, exact: true })).toHaveAttribute("href", file);
  await expect(draft.getByLabel(/^What needs doing/)).toBeEmpty();
  const mixed = new URL(page.url());
  mixed.searchParams.set("equipment", "different-target");
  await page.goto(mixed.href);
  await expect(page.getByText("This link does not identify an available source for a maintenance schedule.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create schedule" })).toHaveCount(0);
});

test("schedule a manual's May inspection without adding other months", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const filename = `Spring inspection ${info.project.name} ${Date.now()}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([`Inspect on the last day of May.\n${filename}`]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await file.getByRole("link", { name: "Schedule maintenance from this page" }).press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename} · page 1`, exact: true });
  await draft.getByLabel(/^What needs doing/).fill("Spring inspection");
  await draft.getByRole("combobox", { name: /^Where the work applies/ }).click();
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await draft.getByRole("radio", { name: /^Start today/ }).check();
  await draft.getByRole("button", { name: "Calendar and seasonal schedules" }).press("Enter");
  const monthly = draft.getByRole("radio", { name: /^Certain months/ });
  await monthly.check();
  const months = draft.getByRole("group", { name: "Which months?" });
  await expect(months.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await months.getByRole("checkbox", { name: "May", exact: true }).check();
  const save = draft.getByRole("button", { name: "Create schedule" });
  await expect(save).toBeDisabled();
  const day = draft.getByRole("combobox", { name: /^Day of the month/ });
  await expect(day).toHaveText("Choose day");
  await day.press("Enter");
  await page.getByRole("option", { name: "Last day of the month" }).click();
  await draft.getByRole("radio", { name: /^Once a year/ }).check();
  await expect(draft.getByRole("combobox", { name: /^Month/ })).toHaveText("Choose month");
  await expect(save).toBeDisabled();
  await monthly.check();
  await expect(months.getByRole("checkbox", { checked: true })).toHaveCount(1);
  await expect(months.getByRole("checkbox", { name: "May" })).toBeChecked();
  await expect(day).toHaveText("Last day of the month");
  await save.press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.locator("dd").filter({ hasText: /^Every May on the last day$/ })).toBeVisible();
});

test("schedule work for the whole property from an unlinked house drawing and return to the cited page", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=house" });
  const filename = `Drainage diagram ${info.project.name} ${Date.now()}.pdf`;
  await page.getByLabel("Choose house document", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename, "Annual drainage inspection"]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(reader.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const file = new URL(page.url()).pathname;
  await reader.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(reader.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  await reader.getByRole("link", { name: "Schedule maintenance from this page", exact: true }).press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename} · page 2`, exact: true });
  const target = draft.getByRole("combobox", { name: /^Where the work applies/ });
  await expect(target).toContainText("Choose equipment");
  await draft.getByLabel(/^What needs doing/).fill("Inspect the property drains");
  await target.press("Enter");
  const search = page.getByRole("searchbox", { name: "Search options" });
  await search.fill("whole property");
  await expect(page.getByRole("option", { name: /^Whole property\b/ })).toBeVisible();
  await search.press("Enter");
  await expect(target).toHaveText("Whole property");
  await draft.getByRole("spinbutton", { name: /^Every/ }).fill("12");
  await draft.getByRole("radio", { name: /^Start today/ }).check();
  await draft.getByRole("button", { name: "Create schedule", exact: true }).press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: "Inspect the property drains", exact: true })).toBeVisible();
  await plan.locator('a[href^="/tasks/"]:visible').first().press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByText("Whole property", { exact: true }).first()).toBeVisible();
  await task.locator(`a[href="${file}?page=2"]`).press("Enter");
  await expect(reader.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  await expect(reader.getByRole("region", { name: "Schedules using this file" }).getByRole("link", { name: /Inspect the property drains/ })).toContainText("Whole property");
});

test("choose when a manual's first monthly inspection is due, then use its real completion for the next task", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  const title = `Inspect drain ${info.project.name} ${Date.now()}`;
  const name = title + ".pdf";
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name, mimeType: "application/pdf", buffer: syntheticPdf([name, "Inspect the drain monthly."]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await reader.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(reader.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  const file = new URL(page.url()).pathname + "?page=2";
  await reader.getByRole("link", { name: "Schedule maintenance from this page" }).press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${name} · page 2`, exact: true });
  await draft.getByLabel(/^What needs doing/).fill(title);
  await draft.getByRole("combobox", { name: /^Where the work applies/ }).click();
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await draft.getByRole("spinbutton", { name: /^Every/ }).fill("1");
  const first = draft.getByRole("radio", { name: /^Choose the first due date/ });
  await expect(first).not.toBeChecked();
  await first.check();
  const chosen = draft.getByLabel(/^First task due on/);
  const save = draft.getByRole("button", { name: "Create schedule", exact: true });
  await expect(save).toBeDisabled();
  await chosen.fill("2024-12-31");
  await draft.getByRole("button", { name: "Calendar and seasonal schedules" }).press("Enter");
  await draft.getByRole("radio", { name: /^Certain months/ }).check();
  await expect(first).toHaveCount(0);
  await draft.getByRole("radio", { name: /^Repeat after each completion/ }).check();
  await expect(first).toBeChecked();
  await expect(chosen).toHaveValue("2024-12-31");
  await draft.getByRole("link", { name: name + " · page 2" }).press("Enter");
  await reader.getByRole("button", { name: "Back to schedule draft" }).press("Enter");
  await expect(chosen).toHaveValue("2024-12-31");
  const preview = draft.locator("section").filter({ has: page.getByRole("heading", { name: "Next three dates" }) });
  await expect(preview.getByRole("listitem").first()).toHaveText(formatDate("2024-12-31"));
  await save.press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByText("The first task’s due date, chosen at setup.", { exact: true })).toBeVisible();
  await expect(plan.locator('a[href^="/tasks/"] time[datetime="2024-12-31"]')).toBeVisible();
  await plan.locator('a[href^="/tasks/"]:visible').first().press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.locator(`a[href="${file}"]`)).toBeVisible();
  await task.getByRole("button", { name: "Complete…", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Record work", exact: true });
  await record.getByRole("button", { name: "Change details or add notes", exact: true }).press("Enter");
  await record.getByRole("radio", { name: "On an earlier date", exact: true }).check();
  await record.getByLabel(/^Date/).fill("2025-01-04");
  await record.getByRole("button", { name: "Record completion", exact: true }).press("Enter");
  await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toBeVisible();
  await task.getByRole("link", { name: "View maintenance plan", exact: true }).press("Enter");
  await plan.locator('a[href^="/tasks/"] time[datetime="2025-02-04"]').click();
  await expect(task.locator('time[datetime="2025-02-04"]')).toBeVisible();
  await expect(task.locator(`a[href="${file}"]`)).toBeVisible();
});

test("repeat a dated task without retyping the chosen first deadline; finish a parked plan from its record", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/tasks/new" });
  const task = page.getByRole("dialog", { name: "Add work", exact: true });
  await task.getByLabel(/^What needs doing/).fill("Inspect water trap " + Date.now());
  await task.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await task.getByLabel(/^Due date/).fill("2028-03-31");
  await task.getByRole("button", { name: "Repeat or add details" }).press("Enter");
  await task.getByRole("radio", { name: /^A set time after it was last done/ }).check();
  await expect(task.getByRole("radio", { name: /^Choose the first due date/ })).toBeChecked();
  await expect(task.getByLabel(/^First task due on/)).toHaveValue("2028-03-31");
  await task.getByRole("radio", { name: /^Ask me later/ }).check();
  await task.getByRole("button", { name: "Create the plan", exact: true }).press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await plan.getByRole("button", { name: "Set a starting point", exact: true }).press("Enter");
  await plan.getByRole("radio", { name: /^Choose the first due date/ }).check();
  await plan.getByLabel(/^First task due on/).fill("2028-08-31");
  await expect(plan.getByRole("heading", { name: "Next three dates" })).toBeVisible();
  await expect(plan.locator("ol li").first()).toHaveText(formatDate("2028-08-31"));
  await plan.getByRole("button", { name: "Set the starting point", exact: true }).press("Enter");
  await expect(plan.locator('a[href^="/tasks/"] time[datetime="2028-08-31"]')).toBeVisible();
});
