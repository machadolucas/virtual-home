import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("record work from filtered Today, browse the task separately and resume its draft", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/tasks/new" });
  const title = `Quick recording fixture ${info.project.name} ${Date.now()}`;
  const create = page.getByRole("dialog", { name: "Add work", exact: true });
  await create.getByLabel(/^What needs doing/).fill(title);
  await create.getByRole("combobox", { name: /^What it is attached to/ }).press("Enter");
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await create.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const taskPath = new URL(page.url()).pathname;
  const origin = "/today?queue=attention&scope=mine";
  await page.goto(origin);

  const main = page.getByRole("main");
  const browse = main.getByRole("link", { name: title, exact: true });
  const quick = main.getByRole("link", { name: `Record work for ${title}`, exact: true });
  const quickHref = taskPath + "?view=record-work";
  await expect(browse).toHaveAttribute("href", taskPath);
  await expect(quick).toHaveAttribute("href", quickHref);
  const writes: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.headers()["next-action"]) writes.push(r.url());
  });

  await quick.press("Enter");
  const form = page.getByRole("dialog", { name: "Record work", exact: true });
  await expect(form).toHaveAccessibleDescription(new RegExp(title));
  await form.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await expect(form).toBeHidden();
  await expect(page).toHaveURL(url => url.pathname + url.search === taskPath);
  const manual = task.getByRole("button", { name: "Complete…", exact: true });
  await expect(manual).toBeFocused();
  await task.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(origin);
  await expect(quick).toBeFocused();

  await quick.press("Enter");
  await form.getByRole("button", { name: "Change details or add notes", exact: true }).press("Enter");
  const note = form.getByRole("textbox", { name: "Notes", exact: true });
  await note.fill("Checked both seals.");
  await expect(note).toHaveValue("Checked both seals.");
  await page.goBack();
  await expect(page).toHaveURL(origin);
  await expect(form).toBeHidden();
  await expect(page.getByText("1 unsaved draft", { exact: true })).toBeVisible();
  await browse.press("Enter");
  await expect(manual).toBeVisible();
  await expect(form).toBeHidden();
  await manual.press("Enter");
  await expect(note).toHaveValue("Checked both seals.");
  await note.press("Escape");
  await expect(form).toBeHidden();
  await task.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(origin);

  await quick.press("Enter");
  await expect(note).toHaveValue("Checked both seals.");
  expect(writes).toHaveLength(0);
  await form.getByRole("button", { name: "Record completion", exact: true }).press("Enter");
  await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toBeVisible();
  expect(writes).toHaveLength(1);
  await task.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(origin);
  await expect(quick).toHaveCount(0);
  await page.goto(quickHref);
  await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toBeVisible();
  await expect(form).toHaveCount(0);
});
