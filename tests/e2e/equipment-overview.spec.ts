import { expect, test } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("Equipment Overview gives direct access to an open task and a saved manual", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const stamp = Date.now();
  const name = `Fixture equipment overview ${stamp}`;
  const manualName = `Operator manual ${stamp}.pdf`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("combobox", { name: "Location", exact: true }).click();
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await create.getByText(/Additional details/).press("Enter");
  await create.getByRole("textbox", { name: "Manufacturer", exact: true }).fill("Fixture maker");
  await create.getByRole("textbox", { name: "Serial number", exact: true }).fill(`SN-${stamp}`);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();

  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
  const equipmentPath = new URL(page.url()).pathname;
  const documentsTab = equipment.getByRole("tab", { name: "Documents", exact: true });
  const overviewTab = equipment.getByRole("tab", { name: "Overview", exact: true });
  const overview = equipment.getByRole("tabpanel", { name: "Overview", exact: true });
  const uploadField = equipment.getByLabel("Choose a manual, nameplate photo or other document", { exact: true });

  await documentsTab.press("Enter");
  await equipment.getByRole("combobox", { name: "File type", exact: true }).click();
  await page.getByRole("option", { name: "Manual", exact: true }).click();
  await uploadField.setInputFiles({ name: manualName, mimeType: "application/pdf", buffer: syntheticPdf([`Synthetic operating instructions ${stamp}.`]) });
  await expect(equipment.getByRole("link", { name: manualName, exact: true })).toBeVisible();

  await page.goto("/tasks/new");
  const taskName = `Inspect fixture filter ${stamp}`;
  const taskForm = page.getByRole("dialog", { name: "Add work", exact: true });
  const due = addDaysLocal(localDateOf(Date.now(), "Europe/Helsinki"), 2);
  await taskForm.getByLabel(/^What needs doing/).fill(taskName);
  await taskForm.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("searchbox", { name: "Search options", exact: true }).fill(name);
  await page.getByRole("option", { name: new RegExp(`^${name}`) }).click();
  await taskForm.getByLabel(/^Due date/).fill(due);
  await taskForm.getByRole("button", { name: "Create task", exact: true }).click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: taskName, exact: true })).toBeVisible();

  await page.goto("/equipment");
  const item = page.getByRole("main").getByRole("link", { name: new RegExp(`^${name}`) });
  await item.press("Enter");
  await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(equipment.getByRole("link", { name: "Show room in House · Lower floor · Room A", exact: true })).toHaveAttribute("href", "/house?sel=room:r-l-a");
  await expect(equipment.getByText("Lower floor · Room A", { exact: true })).toHaveCount(0);
  await expect(equipment.getByText("Fixture maker", { exact: true })).toBeVisible();
  await expect(overview.getByText(`SN-${stamp}`, { exact: true })).toBeVisible();
  await expect(overview.getByText(`Due ${formatDate(due)}`, { exact: true })).toBeVisible();

  await overview.getByRole("link", { name: taskName, exact: true }).press("Enter");
  await expect(task.getByRole("heading", { name: taskName, exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(equipmentPath);
  await overview.getByRole("link", { name: manualName, exact: true }).press("Enter");
  const document = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(document.getByRole("heading", { name: manualName, exact: true })).toBeVisible();
  await page.goBack();
  await expect(overviewTab).toHaveAttribute("aria-selected", "true");
  await equipment.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL("/equipment");
  await expect(item).toBeFocused();

  // Two manuals take the user to the existing tab and focus it, even on a narrow phone.
  await page.goto(`${equipmentPath}?tab=documents`);
  await equipment.getByRole("combobox", { name: "File type", exact: true }).click();
  await page.getByRole("option", { name: "Manual", exact: true }).click();
  const secondManual = `Quick reference ${stamp}.pdf`;
  await uploadField.setInputFiles({ name: secondManual, mimeType: "application/pdf", buffer: syntheticPdf([`Other synthetic operating instructions ${stamp}.`]) });
  await expect(equipment.getByRole("link", { name: secondManual, exact: true })).toBeVisible();
  await overviewTab.press("Enter");
  await overview.getByRole("button", { name: "View manuals (2)", exact: true }).press("Enter");
  await expect(documentsTab).toHaveAttribute("aria-selected", "true");
  await expect(documentsTab).toBeFocused();
  await expect(page).toHaveURL(url => url.searchParams.get("tab") === "documents");
  await page.reload();
  await expect(documentsTab).toHaveAttribute("aria-selected", "true");
  await expect(equipment.getByRole("link", { name: secondManual, exact: true })).toBeVisible();
});
