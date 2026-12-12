import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("an unlinked library manual opens with filing above its preview, ready for existing or new equipment", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  const name = `Fixture operating guide ${Date.now()}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name, mimeType: "application/pdf", buffer: syntheticPdf([name]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const picker = file.getByRole("combobox", { name: "Equipment or project", exact: true });
  const add = file.getByRole("button", { name: "Add new equipment", exact: true });
  await expect(picker).toBeVisible();
  await expect(add).toBeVisible();
  await file.getByRole("button", { name: "View options", exact: true }).press("Enter");
  await expect(file.getByRole("link", { name: "Download", exact: true })).toBeVisible();
  expect(await add.evaluate(button => {
    const download = button.closest('[role="dialog"]')?.querySelector("a[download]");
    return !!download && Boolean(button.compareDocumentPosition(download) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  await picker.click();
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await expect(file.getByRole("combobox", { name: "File type", exact: true })).toHaveText("Manual");
  await add.press("Enter");
  const sibling = file.getByRole("form", { name: "New equipment for this file" }).getByLabel(/^Equipment name/);
  await expect(sibling).toBeFocused();
  await sibling.fill("Another intended unit");
  await file.getByRole("button", { name: "Link file", exact: true }).press("Enter");
  await expect(file.getByRole("region", { name: "Linked records" }).getByRole("link", { name: "Yard lamp" })).toBeVisible();
  await expect(sibling).toBeVisible();
  await expect(sibling).toHaveValue("Another intended unit");
});

test("reuse an equipment-filed manual on the right same-name unit and keep an unsaved document title", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const name = `Fixture fan ${suffix}`;
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("combobox", { name: "Location", exact: true }).click();
  await page.getByRole("option", { name: /^Room B(?:\s|$)/ }).click();
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
  await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
  await equipment.getByText("Replace or take out of service", { exact: true }).click();
  await equipment.getByRole("button", { name: "Take out of service", exact: true }).click();
  const retirement = page.getByRole("dialog", { name: `Take ${name} out of service` });
  await retirement.getByRole("radio", { name: /^Retired in place/ }).check();
  await retirement.getByRole("button", { name: "Record it", exact: true }).click();
  await expect(retirement).toBeHidden();

  await page.goto("/equipment/new");
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
  await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
  const livePath = new URL(page.url()).pathname;
  const modelBase = "/api/house-model/fixture-house";
  const { fingerprint } = await (await page.request.get(`${modelBase}/status`)).json();
  const placed = await page.request.put(`${modelBase}/placements`, { data: {
    fingerprint, viewMode: "normal", placement: { id: randomUUID(), equipmentId: livePath.split("/").at(-1),
      placementKind: "body", floorId: "f-lower", roomId: "r-l-a", position: [1, 0.8, 1] },
  } });
  expect(placed.ok()).toBe(true);

  await page.goto("/documents");
  const filename = `Service booklet ${suffix}.pdf`;
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const filePath = new URL(page.url()).pathname;
  const filing = file.getByText("Link to equipment or project", { exact: true });
  const picker = file.getByRole("combobox", { name: "Equipment or project", exact: true });
  const role = file.getByRole("combobox", { name: "File type", exact: true });
  await expect(picker).toBeHidden();
  await filing.click();
  await picker.click();
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await expect(role).toHaveText("Document");
  await role.click();
  await page.getByRole("option", { name: "Manual", exact: true }).click();
  await file.getByRole("button", { name: "Link file", exact: true }).click();
  await expect(file.getByRole("region", { name: "Linked records" }).getByRole("link", { name: "Yard lamp", exact: true })).toBeVisible();

  await page.goto(`/documents?category=manuals&q=${encodeURIComponent(filename)}`);
  await page.getByRole("main").locator(`a[href="${filePath}"]`).click();
  await expect(picker).toBeHidden();
  await file.getByRole("button", { name: "Edit document details", exact: true }).click();
  const title = file.getByLabel("Title", { exact: true });
  await title.fill("Unfinished household title");
  await filing.click();
  await picker.click();
  await page.getByRole("searchbox", { name: "Search options", exact: true }).fill(name);
  await expect(page.getByRole("option")).toHaveCount(2);
  await expect(page.getByRole("option", { name: /Room B.*Retired/ })).toBeVisible();
  await page.getByRole("option", { name: /Room from House.*Room A.*In service/ }).click();
  await expect(picker).toHaveAccessibleDescription(/Room from House.*Room A.*In service/);
  await expect(role).toHaveText("Manual");
  await file.getByRole("button", { name: "Link file", exact: true }).click();
  const linked = file.getByRole("region", { name: "Linked records" }).getByRole("listitem").filter({ hasText: name });
  await expect(linked).toContainText("Room from House · Room A");
  const unit = linked.getByRole("link", { name, exact: true });
  await expect(unit).toHaveAttribute("href", livePath);
  await expect(unit).toHaveAccessibleDescription(/Room from House.*Room A.*In service/);
  await expect(linked.getByRole("combobox", { name: `File type for ${name}`, exact: true })).toHaveText("Manual");
  await expect(title).toHaveValue("Unfinished household title");
  await unit.click();
  await expect(equipment.getByRole("tabpanel", { name: "Overview" }).getByRole("link", { name: filename, exact: true })).toHaveAttribute("href", `${filePath}?fromEquipment=${livePath.split("/").at(-1)}`);
});
