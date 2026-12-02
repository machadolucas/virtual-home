import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { syntheticPdf } from "../helpers/pdf";

test.use({ serviceWorkers: "block" });

test("cite the displayed page of an equipment file, find another saved file and open the page from a task", async ({ page }, info) => {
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
  await expect(file.getByRole("region", { name: "Instructions using this file" }).getByRole("link", { name: title })).toBeVisible();
});
