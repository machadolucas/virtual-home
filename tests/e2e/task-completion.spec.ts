import { expect, test, type Page } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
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
  const provider = `Inspection service ${suffix}`;
  await page.getByLabel(/^Name/).first().fill(provider);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("heading", { name: provider, exact: true })).toBeVisible();

  await page.goto("/supplies/new");
  const part = `Filter sample ${suffix}`;
  await page.getByLabel(/^Name/).fill(part);
  await page.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page.getByRole("heading", { name: part, exact: true })).toBeVisible();
  const { task, dialog, details, due } = await openDueTask(page, `Inspect fixture ${suffix}`, part);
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
  await save.click();
  const receipt = task.locator("section").filter({ has: page.getByRole("heading", { name: "Recorded work", exact: true }) });
  await expect(receipt.getByText(formatDate(date), { exact: true })).toBeVisible();
  await expect(receipt.getByText(`${provider} · logged by Lucas`, { exact: true })).toBeVisible();
  await expect(receipt.getByText("Partly done", { exact: true })).toBeVisible();
  await expect(receipt.getByText("12 min", { exact: true })).toBeVisible();
  await expect(receipt.getByText(`${part}: 0 pcs (expected 1 pcs)`, { exact: true })).toBeVisible();
});
