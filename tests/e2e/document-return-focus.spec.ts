import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test("Back to equipment focuses a document link replaced while the equipment was parked", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const suffix = Date.now();
  const name = `Return focus unit ${suffix}`;
  const filename = `Guide ${suffix}.pdf`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await equipment.getByRole("tab", { name: "Documents", exact: true }).click();
  await expect(page).toHaveURL(url => url.searchParams.get("tab") === "documents");
  const equipmentUrl = page.url();
  await equipment.getByLabel("Choose a manual, nameplate photo or other document", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([name]),
  });
  const link = equipment.getByRole("link", { name: filename, exact: true });
  await expect(link).toBeVisible();
  const original = await link.elementHandle();
  await link.press("Enter");

  // Filing the document again creates a new row and a new React key.
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  const linkedUnit = reader.getByRole("listitem").filter({ has: page.getByRole("link", { name, exact: true }) });
  page.once("dialog", prompt => prompt.accept());
  await linkedUnit.getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(linkedUnit).toHaveCount(0);
  const picker = reader.getByRole("combobox", { name: "Equipment or project", exact: true });
  if (!await picker.isVisible()) await reader.getByText("Link to equipment or project", { exact: true }).press("Enter");
  await picker.click();
  await page.getByRole("searchbox", { name: "Search options", exact: true }).fill(name);
  await page.getByRole("option", { name: new RegExp(name) }).click();
  await reader.getByRole("combobox", { name: "File type", exact: true }).click();
  await page.getByRole("option", { name: "Manual", exact: true }).click();
  await reader.getByRole("button", { name: "Link file", exact: true }).click();
  await expect(linkedUnit.getByRole("combobox", { name: `File type for ${name}` })).toHaveText("Manual");

  await reader.getByRole("button", { name: "Back to equipment", exact: true }).press("Enter");
  await expect(page).toHaveURL(equipmentUrl);
  await expect(equipment.getByRole("listitem").filter({ hasText: filename }).getByText("Manual", { exact: true })).toBeVisible();
  await expect.poll(() => original!.evaluate(node => node.isConnected)).toBe(false);
  await expect(link).toBeFocused();
});
