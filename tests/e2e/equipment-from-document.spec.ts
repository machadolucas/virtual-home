import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("file a specification with a planned unit while keeping the document in the house library", async ({ page }, info) => {
  const suffix = `${info.project.name} ${Date.now()}`;
  const name = `Planned pump ${suffix}`;
  const filename = `Pump installation drawing ${suffix}.pdf`;
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=house" });
  await page.getByLabel("Choose house document", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([name]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await reader.getByText("Link to equipment or project", { exact: true }).click();
  await reader.getByRole("button", { name: "Add new equipment", exact: true }).click();
  const form = reader.getByRole("form", { name: "New equipment for this file" });
  await form.getByLabel(/^Equipment name/).fill(name);
  await form.locator("summary").click();
  await expect(form.getByRole("combobox", { name: "File type for new equipment" })).toHaveText("Document");
  await form.getByRole("combobox", { name: "Equipment status" }).click();
  await page.getByRole("option", { name: "Planned", exact: true }).click();
  await form.getByRole("button", { name: "Add equipment and link file" }).click();
  const linked = reader.getByRole("region", { name: "Linked records" });
  await expect(linked.getByRole("combobox", { name: `File type for ${name}` })).toHaveText("Document");
  await expect(reader.getByRole("combobox", { name: "House document type" })).toHaveText("General");
  await linked.getByRole("link", { name, exact: true }).click();
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(unit.getByText("Planned", { exact: true })).toBeVisible();
  await expect(unit.getByRole("link", { name: "Schedule maintenance", exact: true })).toHaveCount(0);
});

test("offer the existing unit while naming equipment and carry its chosen file type into the link", async ({ page }, info) => {
  const filename = `Retrofit parts ${info.project.name} ${Date.now()}.pdf`;
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  const fileChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload manual", exact: true }).press("Enter");
  await (await fileChooser).setFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await reader.getByRole("button", { name: "Add new equipment", exact: true }).click();
  const form = reader.getByRole("form", { name: "New equipment for this file" });
  await form.getByLabel(/^Equipment name/).fill("yard   LAMP");
  await expect(form.getByRole("button", { name: "Add a separate unit and link file" })).toBeVisible();
  await form.locator("summary").click();
  await form.getByRole("combobox", { name: "File type for new equipment" }).click();
  await page.getByRole("option", { name: "Document", exact: true }).click();
  await form.getByRole("button", { name: /^Use Yard lamp\b/ }).press("Enter");
  const link = reader.getByRole("button", { name: "Link file", exact: true });
  await expect(link).toBeFocused();
  await expect(reader.getByRole("combobox", { name: "Equipment or project" })).toHaveText("Yard lamp");
  await expect(reader.getByRole("combobox", { name: "File type", exact: true })).toHaveText("Document");
  await link.press("Enter");
  const linked = reader.getByRole("region", { name: "Linked records" });
  await expect(linked.getByRole("link", { name: "Yard lamp", exact: true })).toHaveCount(1);
  await expect(linked.getByRole("combobox", { name: "File type for Yard lamp" })).toHaveText("Document");
});

test("start with a manual and create its equipment once, even after losing the save response", async ({ page, context }, info) => {
  const suffix = `${info.project.name} ${Date.now()}`;
  const name = `Fixture circulation pump ${suffix}`;
  const filename = `Operating manual ${suffix}.pdf`;
  await context.setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([name]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(reader.getByRole("heading", { name: filename })).toBeVisible();
  const filePath = new URL(page.url()).pathname;
  await reader.getByRole("button", { name: "Edit document details", exact: true }).click();
  const titleDraft = reader.getByLabel("Title", { exact: true });
  await titleDraft.fill("Unfinished document title");
  await reader.getByRole("button", { name: "Add new equipment", exact: true }).press("Enter");
  const form = reader.getByRole("form", { name: "New equipment for this file" });
  const input = form.getByRole("textbox", { name: /^Equipment name/ });
  await expect(input).toBeFocused();
  await expect(input).toBeEmpty();
  await input.fill(name);
  await expect(form.locator("summary")).toHaveText("In service · File as manual");
  const submissions: string[] = [];
  await page.route(filePath, async route => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    submissions.push(request.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await input.press("Enter");
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(input).toBeDisabled();
  await expect(form.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  await form.getByRole("button", { name: "Confirm equipment and file link" }).press("Enter");
  await expect(form).toBeHidden();
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toBe(submissions[0]);
  await expect(titleDraft).toHaveValue("Unfinished document title");
  const originalLinks = reader.getByRole("region", { name: "Linked records" });
  const originalLink = originalLinks.getByRole("link", { name, exact: true });
  await expect(originalLink).toBeVisible();
  await expect(originalLinks.getByRole("combobox", { name: `File type for ${name}` })).toHaveText("Manual");
  await expect(reader.getByRole("button", { name: "Add new equipment", exact: true })).toBeHidden();
  await reader.getByText("Link to equipment or project", { exact: true }).press("Enter");
  await reader.getByRole("button", { name: "Add new equipment", exact: true }).click();
  await input.fill(name);
  const already = form.getByRole("listitem").filter({ hasText: "Already linked" });
  const unitHref = await originalLink.getAttribute("href");
  if (!unitHref) throw new Error("Missing equipment destination");
  await expect(already.getByRole("link", { name, exact: true })).toHaveAttribute("href", unitHref);
  await expect(form.getByRole("button", { name: "Add a separate unit and link file" })).toBeVisible();

  const observer = await context.newPage();
  await observer.goto(filePath);
  const linked = observer.getByRole("dialog", { name: "Document", exact: true }).getByRole("link", { name, exact: true });
  await expect(linked).toHaveCount(1);
  await expect(linked).toHaveAttribute("href", unitHref);
  await linked.click();
  const unit = observer.getByRole("dialog", { name: "Equipment", exact: true });
  const overview = unit.getByRole("tabpanel", { name: "Overview" });
  await expect(overview.getByRole("link", { name: filename, exact: true })).toHaveAttribute("href", `${filePath}?fromEquipment=${unitHref.split("/").at(-1)}`);
  await expect(overview.getByRole("link", { name: "Schedule maintenance", exact: true })).toBeVisible();
});
