import { expect, test } from "@playwright/test";
import { nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";
import { publishGaugeProcedure } from "./helpers/procedureTask";

test("start work from instructions, review a changed version and keep the task draft", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  const title = `Gauge instructions ${info.project.name} ${Date.now()}`;
  const origin = await publishGaugeProcedure(page, title);
  const reader = page.getByRole("dialog", { name: "Procedure", exact: true });
  const start = reader.getByRole("link", { name: "Start a task with these instructions" });
  const entry = await start.getAttribute("href");
  expect(entry).toMatch(/^\/tasks\/new\?instructions=[^&]+$/);
  await start.press("Enter");
  const draft = page.getByRole("dialog", { name: `Add work from ${title}`, exact: true });
  const name = draft.getByLabel(/^What needs doing/);
  const target = draft.getByRole("combobox", { name: /^What it is attached to/ });
  const save = draft.getByRole("button", { name: "Create task", exact: true });
  await expect(name).toHaveValue(title);
  await expect(target).toContainText("Choose equipment, a system or a room");
  await expect(save).toBeDisabled();
  await expect(draft.getByRole("region", { name: "Task instructions" })).toContainText("v1");
  await name.fill(`Measure pressure · ${title}`);
  await target.press("Enter");
  const search = page.getByRole("searchbox", { name: "Search options" });
  await search.fill("Yard lamp");
  await search.press("Enter");
  await page.goBack();
  await expect(start).toBeVisible();
  await start.press("Enter");
  await expect(name).toHaveValue(`Measure pressure · ${title}`);
  await expect(target).toContainText("Yard lamp");

  const peer = await page.context().newPage();
  await peer.goto(origin);
  const otherReader = peer.getByRole("dialog", { name: "Procedure", exact: true });
  await otherReader.getByRole("button", { name: "Edit procedure", exact: true }).press("Enter");
  await otherReader.getByRole("textbox", { name: "Step 1 title", exact: true }).fill("Check the updated gauge");
  await otherReader.getByRole("button", { name: "Save procedure", exact: true }).press("Enter");
  await expect(otherReader.getByText("v2 · current version", { exact: true })).toBeVisible();
  await peer.close();

  await save.press("Enter");
  const review = draft.getByRole("link", { name: "Review version 2", exact: true });
  await expect(review).toBeVisible();
  await expect(save).toBeDisabled();
  await review.press("Enter");
  await expect(reader.getByText(/1\s*Check the updated gauge$/)).toBeVisible();
  await reader.getByRole("button", { name: "Back to task draft", exact: true }).press("Enter");
  await expect(name).toHaveValue(`Measure pressure · ${title}`);
  await expect(target).toContainText("Yard lamp");
  await draft.getByRole("button", { name: "Use version 2", exact: true }).press("Enter");
  await save.press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task).toBeVisible();
  await expect(task.getByText(`${title} · version 2`, { exact: true })).toBeVisible();
  await expect(task.getByRole("button", { name: /^Check the updated gauge/ })).toBeVisible();
  const taskPath = new URL(page.url()).pathname;
  await page.goto(origin);
  await expect(start).toHaveCount(0);
  const open = reader.getByRole("region", { name: "Record checks and readings" }).getByRole("link");
  await expect(open).toHaveAttribute("href", taskPath);
  await expect(open).toContainText(`Measure pressure · ${title}`);
  const another = reader.getByRole("link", { name: "Start another task", exact: true });
  await another.press("Enter");
  await expect(name).toHaveValue(title);
  await expect(target).toContainText("Choose equipment, a system or a room");
  await expect(save).toBeDisabled();
  await page.goBack();
  await expect(open).toHaveAttribute("href", taskPath);

  for (const suffix of ["&equipment=fixture", "&instructions=other"]) {
    await page.goto(entry! + suffix);
    await expect(page.getByText("This link does not identify a published procedure.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Create task", exact: true })).toHaveCount(0);
  }
});
