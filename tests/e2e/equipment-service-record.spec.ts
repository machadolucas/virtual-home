import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { syntheticPdf } from "../helpers/pdf";

test.use({ serviceWorkers: "block" });

test("start a service record on the equipment, keep notes between tabs and open the saved record", async ({ page, browser }) => {
  const endpoint = "/api/service-record/targets";
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  let requests = 0;
  await page.route("**" + endpoint, async route => {
    requests++;
    if (requests === 1) await route.fulfill({ status: 503 });
    else await route.continue();
  });
  await login(page, "marja", { next: "/equipment" });
  await page.getByRole("link", { name: /^Yard lamp\b/ }).click();
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  const documents = equipment.getByRole("tab", { name: "Documents", exact: true });
  await documents.click();
  const start = equipment.getByRole("button", { name: "New service record", exact: true });
  await expect(start).toBeVisible();
  expect(requests).toEqual(0);
  await start.press("Enter");
  await expect(equipment.getByRole("alert")).toContainText("Couldn’t load the records");
  await equipment.getByRole("button", { name: "Try again", exact: true }).press("Enter");
  await expect(equipment.getByRole("list", { name: "Linked records" })).toContainText("Yard lamp");
  await expect(equipment.getByLabel("Record type", { exact: true })).toHaveValue("report");
  const notes = equipment.getByLabel("Notes", { exact: true });
  const note = `Changed the fixture seal ${Date.now()}`;
  await notes.fill(note);
  await equipment.getByRole("tab", { name: "Overview", exact: true }).click();
  await expect(notes).toBeHidden();
  await documents.click();
  await expect(notes).toHaveValue(note);
  expect(requests).toEqual(2);
  await equipment.getByRole("button", { name: "Save service record", exact: true }).press("Enter");
  const saved = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(saved.getByText(note, { exact: true })).toBeVisible();
  await saved.getByRole("link", { name: "Yard lamp", exact: true }).press("Enter");
  await documents.click();
  await expect(start).toBeVisible();
  await expect(equipment.getByRole("button", { name: "Save service record" })).toHaveCount(0);

  const guest = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    expect((await guest.request.get(endpoint)).status()).toBe(401);
  } finally {
    await guest.close();
  }
});

test("file an invoice against the right unit when two equipment records have the same name", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const name = `Circulation pump ${Date.now()}`;
  let selectedUnit = "";
  for (const model of ["Series A", "Series B"]) {
    if (model === "Series B") await page.goto("/equipment/new");
    const form = page.getByRole("dialog", { name: "New equipment", exact: true });
    await form.getByRole("textbox", { name: /^Name/ }).fill(name);
    await form.locator("summary").filter({ hasText: "Additional details" }).click();
    await form.getByLabel("Model", { exact: true }).fill(model);
    await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Equipment", exact: true }).getByRole("heading", { name, exact: true })).toBeVisible();
    selectedUnit = new URL(page.url()).pathname;
  }
  await page.goto("/documents");
  const invoice = `Invoice ${Date.now()}.pdf`;
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({
    name: invoice, mimeType: "application/pdf", buffer: syntheticPdf([invoice]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await file.getByRole("button", { name: "View options" }).press("Enter");
  const original = file.getByRole("link", { name: "Download", exact: true });
  await expect(original).toHaveAttribute("download", invoice);
  const download = await original.getAttribute("href");
  await file.getByRole("button", { name: "Use in a service record" }).press("Enter");
  await expect(file.getByRole("button", { name: "Replace attached file" })).toBeVisible();
  await page.getByRole("combobox", { name: /^Equipment, booking or completed work/ }).click();
  const filter = page.getByRole("searchbox", { name: "Search options" });
  await filter.fill(name);
  const choices = page.getByRole("listbox");
  await expect(choices.getByRole("option")).toHaveCount(2);
  await choices.getByRole("option", { name: /Series B/ }).click();
  await expect(page.getByRole("list", { name: "Linked records" })).toContainText("Series B");
  await page.getByRole("button", { name: "Save service record" }).click();
  const saved = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(saved.getByRole("link", { name, exact: true })).toHaveAttribute("href", selectedUnit);
  await expect(saved.getByText("Series B", { exact: true })).toBeVisible();
  await saved.getByRole("button", { name: "View options" }).press("Enter");
  await expect(saved.getByRole("link", { name: "Download", exact: true })).toHaveAttribute("href", download!);

  const savedPath = new URL(page.url()).pathname;
  await page.goto("/documents");
  const category = page.getByRole("navigation", { name: "Document categories" }).getByRole("link", { name: "Service records" });
  await category.click();
  await expect(page.getByRole("button", { name: "New service record" })).toBeVisible();
  await expect(page.getByLabel("Choose document", { exact: true })).toHaveCount(0);
  const search = page.getByRole("textbox", { name: "Search documents" });
  await search.fill(name);
  await search.press("Enter");
  const paperwork = page.getByRole("link", { name: new RegExp(name) });
  await expect(paperwork).toHaveCount(1);
  await expect(paperwork).toHaveAttribute("href", savedPath);
  await expect(category).toHaveAttribute("aria-current", "page");
  await paperwork.click();
  await expect(saved.getByRole("link", { name, exact: true })).toHaveAttribute("href", selectedUnit);
});
