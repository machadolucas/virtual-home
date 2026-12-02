import { expect, test, type Locator, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function createUnit(page: Page, name: string, model: string) {
  await page.goto("/equipment/new");
  const form = page.getByRole("dialog", { name: "New equipment", exact: true });
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.getByText(/Additional details/).press("Enter");
  await form.getByRole("textbox", { name: "Model", exact: true }).fill(model);
  await form.getByRole("textbox", { name: "Serial number", exact: true }).fill(`Original-${model}`);
  await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Equipment", exact: true }).getByRole("heading", { name, exact: true })).toBeVisible();
  return new URL(page.url()).pathname;
}

async function selectIdentifier(text: Locator, from: "start" | "end", length: number) {
  await text.focus();
  await text.press("ControlOrMeta+a");
  await text.press(from === "start" ? "ArrowLeft" : "ArrowRight");
  for (let i = 0; i < length; i++) await text.press(from === "start" ? "Shift+ArrowRight" : "Shift+ArrowLeft");
}

test("review two nameplate identifiers for the right unit, keep a separate title draft and check a lost save", async ({ page, context }, info) => {
  const helperDir = (process.env.VH_DIST_DIR ?? ".next-e2e") === ".next-e2e" ? "native-e2e" : "native";
  test.skip(process.platform !== "darwin" || !existsSync(path.resolve(__dirname, "../../dist", helperDir, "document-ocr")), "Requires the local image reader.");
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment" });
  const stamp = Date.now();
  const name = `Test air cleaner ${info.project.name} ${stamp}`;
  const alpha = await createUnit(page, name, "ALPHA");
  const beta = await createUnit(page, name, "BETA");
  await page.goto("/documents");
  const filename = `Label ${stamp}.png`;
  const color = (stamp % 0x1000000).toString(16).padStart(6, "0");
  const image = await sharp({ create: { width: 48, height: 24, channels: 3, background: `#${color}` } }).png().toBuffer();
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({ name: filename, mimeType: "image/png", buffer: image });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const filePath = new URL(page.url()).pathname;
  await page.route("**/api/attachments/*/recognized-text", route => route.fulfill({ json: { text: "GX-O2\nO017-I" } }));
  await file.getByRole("button", { name: "Read text from photo", exact: true }).press("Enter");
  const recognized = file.getByRole("textbox", { name: "Recognized text from photo" });
  await expect(recognized).toHaveValue("GX-O2\nO017-I");
  await expect(file.getByRole("button", { name: "Use as serial number" })).toHaveCount(0);
  await file.getByRole("button", { name: "Edit document details", exact: true }).click();
  const titleDraft = file.getByLabel("Title", { exact: true });
  await titleDraft.fill("Unfinished label caption");

  const linked = file.getByRole("region", { name: "Linked records" });
  for (const model of ["ALPHA", "BETA"]) {
    const equipment = file.getByRole("combobox", { name: "Equipment or project", exact: true });
    if (!await equipment.isVisible()) await file.getByText("Link to equipment or project", { exact: true }).press("Enter");
    await equipment.click();
    await page.getByRole("searchbox", { name: "Search options", exact: true }).fill(name);
    await page.getByRole("option").filter({ hasText: model }).click();
    await file.getByRole("button", { name: "Link file", exact: true }).click();
    const row = linked.getByRole("listitem").filter({ hasText: model });
    await row.getByRole("combobox", { name: `File type for ${name}` }).click();
    await page.getByRole("option", { name: "Nameplate", exact: true }).click();
    await expect(row.getByRole("combobox")).toHaveText("Nameplate");
  }
  await expect(file.getByRole("button", { name: "Copy text", exact: true })).toBeVisible();
  await file.getByRole("button", { name: "Create instructions from this file" }).click();
  const writer = page.getByRole("dialog", { name: "Create instructions from this file" });
  await expect(writer.getByRole("textbox", { name: "Recognized text from photo" })).toBeVisible();
  await expect(writer.getByRole("button", { name: "Use as model" })).toHaveCount(0);
  await writer.getByRole("button", { name: "Cancel", exact: true }).click();

  await selectIdentifier(recognized, "start", 5);
  await file.getByRole("button", { name: "Use as model", exact: true }).press("Enter");
  const review = file.getByRole("form", { name: "Review equipment identifiers" });
  const proposed = review.getByRole("textbox", { name: "Proposed model", exact: true });
  await expect(proposed).toBeFocused();
  await proposed.fill("GX-02");
  const save = review.getByRole("button", { name: "Save equipment identifiers" });
  await expect(save).toBeDisabled();
  await review.getByRole("combobox", { name: /^Equipment for these identifiers/ }).click();
  await page.getByRole("option").filter({ hasText: "Original-BETA" }).click();
  await expect(proposed).toHaveAccessibleDescription("Saved value · BETA");
  await selectIdentifier(recognized, "end", 6);
  await file.getByRole("button", { name: "Use as serial number", exact: true }).press("Enter");
  const serial = review.getByRole("textbox", { name: "Proposed serial number", exact: true });
  await expect(serial).toHaveValue("O017-I");
  await expect(serial).toHaveAccessibleDescription("Saved value · Original-BETA");
  await review.getByRole("link", { name, exact: true }).press("Enter");
  await expect(page).toHaveURL(url => url.pathname === beta);
  await expect(page.getByRole("dialog", { name: "Equipment", exact: true })).toBeVisible();
  await page.goBack();
  await expect(proposed).toHaveValue("GX-02");
  await expect(serial).toHaveValue("O017-I");
  await expect(titleDraft).toHaveValue("Unfinished label caption");

  const peer = await context.newPage();
  const peerUnit = peer.getByRole("dialog", { name: "Equipment", exact: true });
  await peer.goto(beta);
  await peerUnit.getByRole("button", { name: "Edit details", exact: true }).click();
  await peerUnit.getByRole("textbox", { name: "Model", exact: true }).fill("Changed elsewhere");
  await peerUnit.getByRole("button", { name: "Save changes", exact: true }).first().click();
  await expect(peerUnit.getByRole("textbox", { name: "Model", exact: true })).toBeHidden();
  await save.click();
  await expect(proposed).toHaveAccessibleDescription("Saved value · Changed elsewhere");
  await expect(proposed).toHaveValue("GX-02");
  await expect(serial).toHaveValue("O017-I");
  let identifierWrites = 0;
  await page.route(filePath, async route => {
    const req = route.request();
    if (!req.headers()["next-action"] || !req.postData()?.includes("expectedIdentifiers")) return route.continue();
    identifierWrites++;
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await review.getByRole("button", { name: "Continue with reviewed values" }).click();
  await expect(save).toBeFocused();
  expect(identifierWrites).toBe(0);
  await save.press("Enter");
  const checkSaved = review.getByRole("button", { name: "Check saved identifiers" });
  await expect(checkSaved).toBeVisible();
  await checkSaved.press("Enter");
  await expect(file.getByRole("status").filter({ hasText: "match your proposal" })).toBeVisible();
  expect(identifierWrites).toBe(1);
  await expect(titleDraft).toHaveValue("Unfinished label caption");
  await expect(page.locator("details.vh-record-drafts")).toBeVisible();
  for (const [url, model, number] of [[beta, "GX-02", "O017-I"], [alpha, "ALPHA", "Original-ALPHA"]] as const) {
    await peer.goto(url);
    await peerUnit.getByRole("button", { name: "Edit details", exact: true }).click();
    await expect(peerUnit.getByRole("textbox", { name: "Model", exact: true })).toHaveValue(model);
    await expect(peerUnit.getByRole("textbox", { name: "Serial number", exact: true })).toHaveValue(number);
  }
  await peer.close();
});
