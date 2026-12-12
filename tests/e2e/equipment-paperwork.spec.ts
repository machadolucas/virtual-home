import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("file a manual and schedule maintenance from a new piece of equipment", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  const stamp = `${info.project.name} ${Date.now()}`;
  const name = `Fixture pump ${stamp}`;
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  const overview = unit.getByRole("tabpanel", { name: "Overview" });
  await expect(overview.getByRole("button", { name: "Add manual", exact: true })).toBeVisible();
  const filename = `Pump handbook ${stamp}.pdf`;
  await overview.getByLabel("Choose a manual for this equipment").setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([`Fixture pump handbook ${stamp}`]),
  });
  await expect(overview.getByRole("link", { name: filename, exact: true })).toBeVisible();
  const schedule = overview.getByRole("link", { name: "Schedule maintenance", exact: true });
  await schedule.press("Enter");
  const plan = page.getByRole("dialog", { name: `Schedule maintenance for ${name}`, exact: true });
  const target = plan.getByRole("combobox", { name: /^What it is attached to/ });
  await expect(target).toContainText(name);
  const title = plan.getByLabel(/^What needs doing/);
  const work = `Inspect fixture seal ${stamp}`;
  await title.fill(work);
  await page.goBack();
  await schedule.press("Enter");
  await expect(title).toHaveValue(work);
  await expect(target).toContainText(name);
  await plan.getByRole("radio", { name: /^Start today/ }).check();
  await plan.getByRole("button", { name: "Create the plan", exact: true }).press("Enter");
  const saved = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(saved.getByRole("heading", { name: work, exact: true })).toBeVisible();
  await expect(saved.locator("dt", { hasText: "Attached to" }).locator("..")).toContainText(name);
});

test("paste steps in order, keep the draft, and publish the written instructions", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/procedures" });
  await page.getByRole("button", { name: "New procedure", exact: true }).press("Enter");
  const create = page.getByRole("dialog", { name: "New procedure", exact: true });
  await create.getByLabel(/^Title/).fill(`Fixture steps ${info.project.name} ${Date.now()}`);
  await create.getByRole("button", { name: "Save draft", exact: true }).press("Enter");
  const editor = page.getByRole("dialog", { name: "Procedure", exact: true });
  await editor.getByRole("button", { name: "Paste a list of steps" }).press("Enter");
  const list = editor.getByRole("textbox", { name: "Paste your steps" });
  await expect(list).toBeFocused();
  await list.fill("a".repeat(4001));
  await expect(editor.getByText("One step is longer than 4,000 characters. Split it across two lines.")).toBeVisible();
  await list.fill("Check the fixture label\n\nRead the gauge");
  await editor.getByRole("button", { name: "Add 2 steps", exact: true }).press("Enter");
  await expect(editor.getByRole("textbox", { name: "Step 1 title", exact: true })).toHaveValue("Check the fixture label");
  await expect(editor.getByRole("textbox", { name: "Step 2 title", exact: true })).toHaveValue("Read the gauge");
  await editor.getByRole("button", { name: "Paste a list of steps" }).press("Enter");
  await list.fill("Photograph the reading");
  const save = editor.getByRole("button", { name: "Save procedure", exact: true });
  await expect(save).toBeDisabled();
  await editor.getByRole("button", { name: "Add 1 step", exact: true }).press("Enter");
  await editor.getByRole("button", { name: "Add a step", exact: true }).press("Enter");
  await editor.getByRole("textbox", { name: "Step 4 instructions", exact: true }).fill("Keep this note with the reading.");
  await expect(save).toBeDisabled();
  await editor.getByRole("button", { name: "Give step 4 a title", exact: true }).press("Enter");
  const fourth = editor.getByRole("textbox", { name: "Step 4 title", exact: true });
  await expect(fourth).toBeFocused();
  await fourth.fill("Record the result");
  await save.press("Enter");
  await expect(editor.getByRole("button", { name: "Edit procedure", exact: true })).toBeVisible();
  await expect(editor.getByText(/3\s*Photograph the reading$/)).toBeVisible();
  await expect(editor.getByText("Keep this note with the reading.", { exact: true })).toBeVisible();
});
