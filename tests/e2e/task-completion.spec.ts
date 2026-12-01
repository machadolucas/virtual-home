import { expect, test, type Page } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { formatDate, formatMonth } from "@/features/maintenance/dueDate";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function openDueTask(page: Page, title: string, part?: string) {
  await page.goto("/tasks/new");
  const editor = page.getByRole("dialog", { name: "Add work", exact: true });
  await editor.getByLabel(/^What needs doing/).fill(title);
  await editor.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  const due = localDateOf(Date.now(), "Europe/Helsinki");
  await editor.getByLabel(/^Due date/).fill(due);
  await editor.getByRole("button", { name: "Repeat or add details", exact: true }).click();
  await editor.getByRole("combobox", { name: /^Assigned to/ }).click();
  await page.getByRole("option", { name: "Marja", exact: true }).click();
  await editor.getByLabel("Roughly how long", { exact: true }).fill("35");
  if (part) {
    await editor.getByRole("combobox", { name: "Part", exact: true }).click();
    await page.getByRole("option", { name: new RegExp(part) }).click();
    await editor.getByRole("button", { name: "Add", exact: true }).click();
  }
  await editor.getByRole("button", { name: "Create task", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  await page.goto("/today?queue=attention");
  await page.getByRole("link", { name: title, exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Complete…", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Record work", exact: true });
  const details = dialog.getByRole("button", { name: "Change details or add notes", exact: true });
  return { task, dialog, details, due };
}

test("a member confirms ordinary work with their own name and no inferred time spent", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas");
  const title = `Completion fixture ${info.project.name} ${Date.now()}`;
  const { task, dialog, details } = await openDueTask(page, title);
  await expect(dialog.getByText("Done · Just now · Lucas (you)", { exact: true })).toBeVisible();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(dialog.getByRole("spinbutton")).toHaveCount(0);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  const taskPath = new URL(page.url()).pathname;
  const submissions: string[] = [];
  await page.route(url => url.pathname === taskPath, async route => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    submissions.push(request.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  const save = dialog.getByRole("button", { name: "Record completion", exact: true });
  await save.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("The connection was interrupted");
  await page.keyboard.press("Escape");
  await task.getByRole("button", { name: "Complete…", exact: true }).click();
  await expect(dialog.getByText("Done · Just now · Lucas (you)", { exact: true })).toBeVisible();
  await save.click();
  const receipt = task.locator("section").filter({ has: page.getByRole("heading", { name: "Recorded work", exact: true }) });
  await expect(receipt.getByText("Lucas", { exact: true })).toBeVisible();
  await expect(receipt.getByText("Done", { exact: true })).toBeVisible();
  await expect(receipt.getByText("Effort", { exact: true })).toHaveCount(0);
  expect(submissions).toHaveLength(2);
  const keys = submissions.map(body => body.match(/"requestId":"([^"]+)"/)?.[1]);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
});

test("stock and partial work on an earlier date are reviewed before saving", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/providers/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const provider = `Inspection service and fixture maintenance crew ${suffix}`;
  await page.getByLabel(/^Name/).first().fill(provider);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("heading", { name: provider, exact: true })).toBeVisible();
  const providerPath = new URL(page.url()).pathname;

  await page.goto("/supplies/new");
  const part = `Filter sample ${suffix}`;
  await page.getByLabel(/^Name/).fill(part);
  await page.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page.getByRole("heading", { name: part, exact: true })).toBeVisible();
  const title = `Inspect fixture ${suffix}`;
  const { task, dialog, details, due } = await openDueTask(page, title, part);
  await expect(details).toHaveAttribute("aria-expanded", "false");
  const used = dialog.getByRole("spinbutton", { name: `Quantity of ${part} used, in pcs`, exact: true });
  await expect(used).toHaveValue("1");
  await dialog.getByRole("button", { name: "Record completion", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Not enough stock");
  const save = dialog.getByRole("button", { name: "Submit again", exact: true });
  await expect(save).toBeDisabled();
  await used.fill("");
  await expect(used).toHaveAccessibleDescription(/Type how much was used/);
  await used.fill("0");
  await expect(save).toBeEnabled();

  await details.press("Enter");
  const effort = dialog.getByLabel("How long did it take", { exact: true });
  await expect(effort).toBeEmpty();
  await expect(effort).toHaveAccessibleDescription(/Planned estimate: 35 min/);
  await effort.fill("12");
  await dialog.getByRole("combobox", { name: /^Who did it/ }).click();
  await page.getByRole("option", { name: new RegExp(provider) }).click();
  await dialog.getByRole("combobox", { name: "How did it go", exact: true }).click();
  await page.getByRole("option", { name: "Partly done", exact: true }).click();
  await expect(dialog.getByText(/Recording partial work closes this task/)).toBeVisible();
  await dialog.getByRole("radio", { name: "On an earlier date", exact: true }).check();
  await expect(save).toBeDisabled();
  const date = addDaysLocal(due, -1);
  await dialog.getByLabel(/^Date/).fill(date);
  const precision = dialog.getByRole("combobox", { name: "How sure are you?", exact: true });
  await expect(precision).toContainText("That day");
  await precision.click();
  await page.getByRole("option", { name: "Exact date and time", exact: true }).click();
  const time = dialog.getByLabel(/^Time/);
  await expect(time).toBeEmpty();
  await expect(time).toHaveAccessibleDescription(/Enter the time/);
  await details.click();
  await expect(dialog.getByRole("alert")).toContainText("Enter the time");
  await expect(save).toBeDisabled();
  await details.click();
  await precision.click();
  await page.getByRole("option", { name: "That day", exact: true }).click();
  await details.click();
  await expect(dialog.getByText(`Partly done · ${formatDate(date)} · ${provider} · 12 min`, { exact: true })).toBeVisible();
  await details.click();
  await precision.click();
  await page.getByRole("option", { name: "Sometime that month", exact: true }).click();
  await details.click();
  const month = formatMonth(date);
  await expect(dialog.getByText(`Partly done · ${month} · ${provider} · 12 min`, { exact: true })).toBeVisible();
  await save.click();
  const receipt = task.locator("section").filter({ has: page.getByRole("heading", { name: "Recorded work", exact: true }) });
  await expect(receipt.getByText(month, { exact: true })).toBeVisible();
  await expect(receipt.getByText(`${provider} · logged by Lucas`, { exact: true })).toBeVisible();
  await expect(receipt.getByText("Partly done", { exact: true })).toBeVisible();
  await expect(receipt.getByText("12 min", { exact: true })).toBeVisible();
  await expect(receipt.getByText(`${part}: 0 pcs (expected 1 pcs)`, { exact: true })).toBeVisible();

  const taskPath = new URL(page.url()).pathname;
  const sameMonth = date.slice(0, 8) + (date.endsWith("-01") ? "02" : "01");
  const historyPath = `/history?type=completions&from=${sameMonth}&to=${sameMonth}`;
  await page.goto(historyPath);
  const filters = page.getByRole("button", { name: "Filters", exact: true });
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  await expect(filters).toHaveAccessibleDescription(`${formatDate(sameMonth)} · Completions`);
  await expect(page.locator('main a[href^="/history/completions/"]:visible').first()).toBeInViewport();
  const titleLink = page.getByRole("link", { name: title, exact: true });
  const entry = page.getByRole("row").or(page.getByRole("listitem")).filter({ has: titleLink });
  for (const text of ["Partly done", month, `${provider} · logged by Lucas`]) {
    await expect(entry).toContainText(text);
  }
  await expect(entry).not.toContainText(formatDate(date));
  const destination = await titleLink.getAttribute("href");
  const completionPath = new URL(destination!, page.url()).pathname;
  const completionId = completionPath.split("/").pop();
  expect(completionPath).toMatch(/^\/history\/completions\/[^/]+$/);
  await titleLink.press("Enter");
  const recorded = page.getByRole("dialog", { name: "Recorded completion", exact: true });
  await expect(recorded.getByText("1 entry", { exact: true })).toBeVisible();
  await expect(recorded).toContainText("Partly done");
  await expect(recorded).toContainText(month);
  await expect(recorded).not.toContainText(formatDate(date));
  await expect(recorded).toContainText(`${provider} · logged by Lucas`);
  await expect(recorded.getByRole("link", { name: "Open maintenance task" })).toHaveAttribute("href", `${taskPath}#completion-${completionId}`);
  await recorded.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(historyPath);

  const search = page.getByRole("combobox", { name: "Search the house", exact: true });
  const narrow = await page.evaluate(() => matchMedia("(max-width: 767px)").matches);
  if (narrow) await expect(search).toHaveAttribute("placeholder", "Search");
  await search.fill(title);
  const summary = `Partly done · ${month} · ${provider} · logged by Lucas`;
  const result = page.getByRole("group", { name: "Completed work", exact: true }).getByRole("option");
  await expect(result).toHaveAccessibleName(`${title} ${summary}`);
  const visual = await result.getByText(summary, { exact: true }).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = element.getBoundingClientRect();
    const lines = [...range.getClientRects()];
    return { lines: lines.length, fits: lines.every(line => line.left >= box.left - 1 && line.right <= box.right + 1
      && line.top >= box.top - 1 && line.bottom <= box.bottom + 1) };
  });
  expect(visual.fits).toBe(true);
  if (narrow) expect(visual.lines).toBeGreaterThan(1);
  await page.getByRole("option", { name: "View all results", exact: true }).click();
  const hit = page.getByRole("main").getByRole("link", { name: `${title} ${summary}`, exact: true });
  await expect(hit).toHaveAttribute("href", completionPath);
  await hit.press("Enter");
  await expect(recorded).toBeVisible();
  await recorded.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/search" && url.searchParams.get("q") === title);

  await page.goto(providerPath);
  const providerWork = page.getByRole("dialog", { name: "Provider", exact: true }).getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: title, exact: true }) });
  await expect(providerWork).toContainText(month);
  await expect(providerWork).not.toContainText(formatDate(date));
  await expect(providerWork).toContainText("Partly done");
  await expect(providerWork.getByRole("link")).toHaveAttribute("href", completionPath);
  await page.goto("/equipment");
  await page.getByRole("main").getByRole("link").filter({ has: page.getByText("Yard lamp", { exact: true }) }).click();
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await equipment.getByRole("tab", { name: "History", exact: true }).click();
  const work = equipment.getByRole("listitem").filter({ has: page.getByRole("link", { name: title, exact: true }) });
  await expect(work).toContainText(month);
  await expect(work).not.toContainText(formatDate(date));
  await expect(work).toContainText("Partly done");
  await expect(work).toContainText(`${provider} · logged by Lucas`);
  await expect(work.getByRole("link")).toHaveAttribute("href", completionPath);
});
