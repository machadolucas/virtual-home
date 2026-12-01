import { expect, test, type Page } from "@playwright/test";
import { disableServiceWorkerRegistration } from "./helpers/house";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function addPlannedEquipment(page: Page, name: string, direct: boolean) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "marja", { next: direct ? "/equipment/new" : "/equipment" });
  if (!direct) await page.getByRole("link", { name: "Add equipment", exact: true }).press("Enter");
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  const details = create.locator("summary").filter({ hasText: "Additional details" });
  await expect(create.getByText("Service status · In service", { exact: true })).toBeVisible();
  await expect(create.getByRole("combobox", { name: "Service status" })).toBeHidden();
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("combobox", { name: "Location", exact: true }).press("Enter");
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await details.press("Enter");
  await create.getByRole("combobox", { name: "Service status", exact: true }).press("Enter");
  await page.getByRole("option", { name: "Planned", exact: true }).click();
  await create.getByRole("textbox", { name: "Manufacturer", exact: true }).fill("Fixture manufacturer");
  await create.getByRole("textbox", { name: "Serial number", exact: true }).fill("SERIAL-STATUS");
  await details.press("Enter");
  await expect(create.getByText("Service status · Planned", { exact: true })).toBeVisible();
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(record.getByText("Planned", { exact: true }).first()).toBeVisible();
  return record;
}

test("record a new appliance before installation, then put it in service without inventing a date", async ({ page }) => {
  const name = `Boxed appliance fixture ${Date.now()}`;
  const record = await addPlannedEquipment(page, name, false);
  await expect(record.getByRole("link", { name: /Show room in House.*Room A/ })).toBeVisible();
  await expect(record.getByText("Fixture manufacturer", { exact: true })).toBeVisible();
  await record.getByRole("tab", { name: "Maintenance", exact: true }).press("Enter");
  await expect(record.getByRole("link", { name: "Add work", exact: true })).toHaveCount(0);
  await record.getByRole("button", { name: "Edit details", exact: true }).press("Enter");
  const status = record.getByRole("combobox", { name: "Service status", exact: true });
  await expect(status).toHaveText("Planned");
  await status.press("Enter");
  await page.getByRole("option", { name: "In service", exact: true }).click();
  const installation = record.getByRole("combobox", { name: "Installation date", exact: true });
  await expect(installation).toHaveText("Not recorded");
  const save = record.getByRole("group", { name: "Equipment form actions" }).getByRole("button", { name: "Save changes" });
  await save.press("Enter");
  await expect(status).toBeHidden();
  await expect(record.getByText("In service", { exact: true }).first()).toBeVisible();
  await record.getByRole("tab", { name: "Maintenance", exact: true }).press("Enter");
  await expect(record.getByRole("link", { name: "Add work", exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Edit details", exact: true }).press("Enter");
  await expect(installation).toHaveText("Not recorded");
  await expect(record.getByRole("textbox", { name: "Serial number", exact: true })).toHaveValue("SERIAL-STATUS");
  await expect(status).toHaveCount(0);
});

test("a concurrent removal keeps its status and allows the pending metadata edit to be saved", async ({ page }) => {
  const name = `Withdrawn appliance fixture ${Date.now()}`;
  const record = await addPlannedEquipment(page, name, true);
  const path = new URL(page.url()).pathname;
  await record.getByRole("button", { name: "Edit details", exact: true }).press("Enter");
  const model = record.getByRole("textbox", { name: "Model", exact: true });
  await model.fill("Fixture model retained");
  await record.getByRole("combobox", { name: "Service status", exact: true }).press("Enter");
  await page.getByRole("option", { name: "In service", exact: true }).click();

  const other = await page.context().newPage();
  try {
    await disableServiceWorkerRegistration(other);
    await other.goto(path);
    const latest = other.getByRole("dialog", { name: "Equipment", exact: true });
    await latest.getByText("Replace or take out of service", { exact: true }).press("Enter");
    await latest.getByRole("button", { name: "Take out of service", exact: true }).click();
    const remove = other.getByRole("dialog", { name: `Take ${name} out of service`, exact: true });
    await remove.getByRole("textbox", { name: "Note", exact: true }).fill("Fixture return receipt retained");
    await remove.getByRole("button", { name: "Record it", exact: true }).click();
    await expect(remove).toBeHidden();
    await expect(latest.getByText("Removed", { exact: true }).first()).toBeVisible();
  } finally { await other.close(); }

  const save = record.getByRole("group", { name: "Equipment form actions" }).getByRole("button", { name: "Save changes" });
  await save.press("Enter");
  await expect(record.getByRole("alert")).toContainText("The service status changed");
  await expect(record.getByText("Current service status · Removed", { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  await record.getByRole("button", { name: "Keep current status", exact: true }).press("Enter");
  await expect(model).toHaveValue("Fixture model retained");
  await save.press("Enter");
  await expect(model).toBeHidden();
  await expect(record.getByText("Removed", { exact: true }).first()).toBeVisible();
  await record.getByRole("button", { name: "Edit details", exact: true }).press("Enter");
  await expect(model).toHaveValue("Fixture model retained");
  await expect(record.getByRole("textbox", { name: "Notes about this unit and how to find it" })).toHaveValue("Fixture return receipt retained");
  await expect(record.getByRole("combobox", { name: "Service status" })).toHaveCount(0);
});

for (const choice of ["Keep current note", "Use my edited note"] as const) {
  test(`resolve a competing note with “${choice}” and keep unrelated edits`, async ({ page }) => {
    const name = `Equipment note fixture ${Date.now()}`;
    const record = await addPlannedEquipment(page, name, true);
    const path = new URL(page.url()).pathname;
    await record.getByRole("button", { name: "Edit details", exact: true }).press("Enter");
    const note = record.getByRole("textbox", { name: "Notes about this unit and how to find it" });
    const model = record.getByRole("textbox", { name: "Model", exact: true });
    await note.fill("Note from this editor");
    await model.fill("Fixture model changed");
    const other = await page.context().newPage();
    try {
      await disableServiceWorkerRegistration(other);
      await other.goto(`${path}?edit=1`);
      const latest = other.getByRole("dialog", { name: "Equipment", exact: true });
      const edited = latest.getByRole("textbox", { name: "Notes about this unit and how to find it" });
      await edited.fill("Note from another editor");
      await latest.getByRole("group", { name: "Equipment form actions" }).getByRole("button", { name: "Save changes" }).click();
      await expect(edited).toBeHidden();
    } finally { await other.close(); }

    const save = record.getByRole("group", { name: "Equipment form actions" }).getByRole("button", { name: "Save changes" });
    await save.press("Enter");
    await expect(record.getByRole("alert")).toContainText("The note changed while you were editing");
    await expect(record.getByText("Note from another editor", { exact: true })).toBeVisible();
    await expect(note).toHaveValue("Note from this editor");
    await expect(save).toBeDisabled();
    await record.getByRole("button", { name: choice, exact: true }).press("Enter");
    const expected = choice === "Keep current note" ? "Note from another editor" : "Note from this editor";
    await expect(note).toHaveValue(expected);
    await expect(model).toHaveValue("Fixture model changed");
    await save.press("Enter");
    await expect(note).toBeHidden();
    await record.getByRole("button", { name: "Edit details", exact: true }).press("Enter");
    await expect(note).toHaveValue(expected);
    await expect(model).toHaveValue("Fixture model changed");
  });
}
