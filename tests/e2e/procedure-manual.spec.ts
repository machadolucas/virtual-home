import { expect, test } from "@playwright/test";
import { localDateOf } from "@/domain/time";
import { login, nextClientIp } from "./fixtures";
import { syntheticPdf } from "../helpers/pdf";

test.use({ serviceWorkers: "block" });

test("cite the displayed equipment page, open it from a task and reuse its published steps for recurring work", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const equipmentName = `Synthetic air cleaner ${suffix}`;
  const source = `Care guide ${suffix}.pdf`;
  const supplement = `Service sheet ${suffix}.pdf`;
  const title = `Clean the filter ${suffix}`;
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  const document = page.getByRole("dialog", { name: "Document", exact: true });
  const procedure = page.getByRole("dialog", { name: "Procedure", exact: true });
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(equipmentName);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  await unit.getByRole("tab", { name: "Documents", exact: true }).click();
  const input = unit.getByLabel("Choose a manual, nameplate photo or other document", { exact: true });
  // Ordinary equipment documents also work, regardless of how the household originally filed them.
  for (const filename of [source, supplement]) {
    await input.setInputFiles({ name: filename, mimeType: "application/pdf",
      buffer: syntheticPdf([`Cover of ${filename}`, `Wash the filter ${filename}`]) });
    await expect(unit.getByRole("link", { name: filename, exact: true })).toBeVisible();
    await expect(unit.getByRole("status").filter({ hasText: "Attached " })).toHaveText(`Attached ${filename}`);
    await expect(page.locator(".vh-toast-stack")).not.toContainText("File attached");
  }
  await unit.getByRole("link", { name: source, exact: true }).press("Enter");
  await expect(document.getByRole("heading", { name: source, exact: true })).toBeVisible();
  const sourcePath = new URL(page.url()).pathname;
  await document.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(document.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  const fromPage = "Create instructions from this page";
  await document.getByRole("button", { name: fromPage }).press("Enter");
  const creator = page.getByRole("dialog", { name: fromPage, exact: true });
  await expect(creator).toHaveAccessibleDescription(`${source} · page 2`);
  await creator.getByLabel(/^Title/).fill(title);
  await creator.getByRole("button", { name: "Save draft", exact: true }).press("Enter");
  await expect(procedure.getByText(`Saved file · ${source}`, { exact: true })).toBeVisible();
  await expect(procedure.getByLabel("First page", { exact: true })).toHaveValue("2");
  await procedure.getByRole("button", { name: "Add a step", exact: true }).press("Enter");
  await procedure.getByRole("textbox", { name: "Step 1 title", exact: true }).fill("Wash and dry the removable filter");

  await procedure.getByRole("button", { name: "Add a reference", exact: true }).press("Enter");
  await procedure.getByRole("button", { name: "Choose a saved file", exact: true }).press("Enter");
  await procedure.getByRole("searchbox", { name: "Search reference files" }).fill(equipmentName);
  await procedure.getByRole("list", { name: "Matching reference files" })
    .getByRole("button", { name: `${supplement} ${equipmentName}`, exact: true }).press("Enter");
  await expect(procedure.getByLabel(/^Label/).last()).toHaveValue(supplement);
  await procedure.getByRole("button", { name: "Save procedure", exact: true }).press("Enter");
  const openFile = procedure.getByRole("link", { name: `Open file for ${source}`, exact: true });
  await expect(openFile).toHaveAttribute("href", `${sourcePath}?page=2`);
  const procedurePath = new URL(page.url()).pathname;
  await openFile.press("Enter");
  await expect(document.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  await document.getByRole("region", { name: "Instructions using this file" }).getByRole("link", { name: title }).press("Enter");
  await expect(page).toHaveURL(procedurePath);
  await procedure.getByRole("link", { name: "Start a task with these instructions" }).press("Enter");
  const taskForm = page.getByRole("dialog", { name: `Add work from ${title}`, exact: true });
  await taskForm.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: new RegExp(equipmentName) }).click();
  await taskForm.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  await page.getByRole("dialog", { name: "Task", exact: true })
    .getByRole("link", { name: `Open file for ${source}`, exact: true }).press("Enter");
  await expect(document.getByText("Page 2 / 2", { exact: true })).toBeVisible();

  await document.getByRole("link", { name: "Schedule maintenance from this page" }).press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${source} · page 2`, exact: true });
  const what = draft.getByLabel(/^What needs doing/);
  const choices = draft.getByRole("region", { name: "Instructions from this page" });
  const reuse = choices.getByRole("button", { name: `Use steps from ${title}, version 1`, exact: true });
  await expect(draft.getByRole("combobox", { name: /^Where the work applies/ })).toHaveText(equipmentName);
  await expect(what).toBeEmpty();
  await expect(choices.getByRole("button", { name: "Remove instructions" })).toHaveCount(0);
  await reuse.press("Enter");
  await expect(what).toHaveValue(title);
  await choices.getByRole("button", { name: "Remove instructions" }).press("Enter");
  const customTitle = `Rinse the filter ${suffix}`;
  await what.fill(customTitle);
  await draft.getByRole("spinbutton", { name: /^Every/ }).fill("3");
  await reuse.press("Enter");
  await expect(what).toHaveValue(customTitle);
  await expect(draft.getByRole("spinbutton", { name: /^Every/ })).toHaveValue("3");
  await draft.getByRole("radio", { name: /^Choose the first due date/ }).check();
  await draft.getByLabel(/^First task due on/).fill(localDateOf(Date.now(), "Europe/Helsinki"));
  await draft.getByRole("button", { name: "Create schedule", exact: true }).press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: customTitle, exact: true })).toBeVisible();
  await plan.locator('a[href^="/tasks/"]:visible').first().press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("button", { name: /Wash and dry the removable filter/ })).toBeVisible();
  await expect(task.getByRole("link", { name: `Open file for ${source}`, exact: true })).toHaveAttribute("href", `${sourcePath}?page=2`);
  await task.getByRole("button", { name: "Step done", exact: true }).press("Enter");
  await expect(task.getByText("1 of 1 steps", { exact: true })).toBeVisible();
});

test("returning to Procedures after creating a draft leaves the creation dialog closed and reset", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/procedures" });
  const add = page.getByRole("button", { name: "New procedure", exact: true });
  await add.press("Enter");
  const creator = page.getByRole("dialog", { name: "New procedure", exact: true });
  const title = `New instructions ${info.project.name} ${Date.now()}`;
  await creator.getByLabel(/^Title/).fill(title);
  await creator.getByLabel("Summary").fill("Summary for this procedure only");
  const submissions: string[] = [];
  await page.route("/procedures", async route => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    submissions.push(request.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await creator.getByRole("button", { name: "Save draft", exact: true }).press("Enter");
  await expect(creator.getByRole("alert")).toContainText("Confirm the previous creation");
  await expect(creator.getByLabel(/^Title/)).toBeDisabled();
  await expect(creator.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await creator.getByRole("button", { name: "Confirm previous creation" }).press("Enter");
  const record = page.getByRole("dialog", { name: "Procedure", exact: true });
  await expect(record.getByLabel(/^Title/)).toHaveValue(title);
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toBe(submissions[0]);
  await record.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL("/procedures");
  await expect(creator).toBeHidden();
  await add.press("Enter");
  await expect(creator.getByLabel(/^Title/)).toHaveValue("");
  await expect(creator.getByLabel("Summary")).toHaveValue("");
  await creator.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await page.reload();
  await expect(page.getByRole("main").getByRole("link", { name: title, exact: true })).toHaveCount(1);
});

test("save written instructions from a PDF page in one go and keep the full text of long steps", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const title = `Read a fixture dial ${info.project.name} ${Date.now()}`;
  const filename = `${title}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf(["Fixture handbook", title]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await file.getByRole("button", { name: "Next", exact: true }).click();
  const filePath = new URL(page.url()).pathname;
  const from = "Create instructions from this page";
  await file.getByRole("button", { name: "Edit document details", exact: true }).click();
  const unsavedTitle = file.getByRole("textbox", { name: "Title", exact: true });
  await unsavedTitle.fill("Continue editing this handbook");
  await file.getByRole("button", { name: from }).click();
  const editor = page.getByRole("dialog", { name: from, exact: true });
  await editor.getByLabel(/^Title/).fill(title);
  const text = "Read the fixture dial. " + "Write down the reading and its unit. ".repeat(7).trim();
  await editor.getByRole("textbox", { name: "Steps", exact: true }).fill(`1. Check the label\n2. ${text}`);
  await expect(editor.getByRole("button", { name: "Save instructions", exact: true })).toBeEnabled();
  await editor.getByLabel(/^Title/).press("Enter");
  const reader = page.getByRole("dialog", { name: "Procedure", exact: true });
  await expect(reader.getByText("v1 · current version", { exact: true })).toBeVisible();
  await expect(reader.getByText(/1\s*Check the label$/)).toBeVisible();
  await expect(reader.getByText(text, { exact: true })).toBeVisible();
  const citation = reader.getByRole("link", { name: `Open file for ${filename}`, exact: true });
  await expect(citation).toHaveAttribute("href", `${filePath}?page=2`);
  await citation.press("Enter");
  await expect(file.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  await expect(unsavedTitle).toHaveValue("Continue editing this handbook");
  await expect(file.getByRole("region", { name: "Instructions using this file" }).getByRole("link", { name: title })).toBeVisible();
});

test("group wrapped instructions from a manual page and keep three runnable steps on the original task", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const title = `Clean the inlet ${info.project.name} ${Date.now()}`;
  const filename = `${title}.pdf`;
  const raw = "1. Open the filter\naccess cover.\n2. Add\n0.5 litres of water.\n3. Refit the cover.";
  const grouped = "1. Open the filter access cover.\n2. Add 0.5 litres of water.\n3. Refit the cover.";
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([title, raw]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await file.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(file.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  const filePath = new URL(page.url()).pathname;
  const from = "Create instructions from this page";
  await file.getByRole("button", { name: from }).press("Enter");
  const creator = page.getByRole("dialog", { name: from, exact: true });
  await creator.getByLabel(/^Title/).fill(title);
  await creator.getByText("Choose text from page 2", { exact: true }).press("Enter");
  const passage = creator.getByRole("textbox", { name: "Text on page 2" });
  await passage.press("ControlOrMeta+a");
  await creator.getByRole("button", { name: "Add selected text to steps", exact: true }).press("Enter");
  const steps = creator.getByRole("textbox", { name: "Steps", exact: true });
  const original = await passage.inputValue();
  expect(original.trim()).toBe(raw);
  await expect(steps).toHaveValue(original);
  const group = creator.getByRole("button", { name: "Use 3 numbered steps", exact: true });
  await group.press("Enter");
  await expect(steps).toHaveValue(grouped);
  await expect(steps).toBeFocused();
  await creator.getByRole("button", { name: "Undo grouping", exact: true }).press("Enter");
  await expect(steps).toHaveValue(original);
  await group.press("Enter");
  await creator.getByRole("button", { name: "Save instructions", exact: true }).press("Enter");

  const reader = page.getByRole("dialog", { name: "Procedure", exact: true });
  const citation = { name: `Open file for ${filename}`, exact: true };
  await expect(reader.getByRole("link", citation)).toHaveAttribute("href", `${filePath}?page=2`);
  await reader.getByRole("link", { name: "Start a task with these instructions" }).press("Enter");
  const draft = page.getByRole("dialog", { name: `Add work from ${title}`, exact: true });
  await draft.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await draft.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByText("0 of 3 steps", { exact: true })).toBeVisible();
  await expect(task.getByRole("button", { name: /^Open the filter access cover\./ })).toBeVisible();
  await task.getByRole("button", { name: "Step done", exact: true }).press("Enter");
  await expect(task.getByText("1 of 3 steps", { exact: true })).toBeVisible();
  const taskPath = new URL(page.url()).pathname;
  await task.getByRole("link", citation).press("Enter");
  await expect(file.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  await file.getByRole("region", { name: "Instructions using this file" }).getByRole("link", { name: title }).press("Enter");

  await reader.getByRole("button", { name: "Edit procedure", exact: true }).press("Enter");
  await reader.getByRole("button", { name: "Paste a list of steps", exact: true }).press("Enter");
  await reader.getByRole("textbox", { name: "Paste your steps" }).fill("1) Inspect the drain\nscreen.\n2) Refit the screen.");
  await reader.getByRole("button", { name: "Use 2 numbered steps", exact: true }).press("Enter");
  await reader.getByRole("button", { name: "Add 2 steps", exact: true }).press("Enter");
  await reader.getByRole("button", { name: "Save procedure", exact: true }).press("Enter");
  await expect(reader.getByText("v2 · current version", { exact: true })).toBeVisible();
  await expect(reader.getByText(/4\s*Inspect the drain screen\.$/)).toBeVisible();
  await page.goto(taskPath);
  await expect(task.getByText(/version 1 \(the version this task was created with\)/)).toBeVisible();
  await expect(task.getByText("1 of 3 steps", { exact: true })).toBeVisible();
  await expect(task.getByRole("button", { name: /^Add 0\.5 litres of water\./ })).toBeVisible();
  await expect(task.getByRole("link", citation)).toHaveAttribute("href", `${filePath}?page=2`);
});
