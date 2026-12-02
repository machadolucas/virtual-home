import { expect, test, type Page } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function openManual(page: Page, filename: string) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf",
    buffer: syntheticPdf([`Inspect cap.\nClose cover.\n${filename}`, "Rinse seal.\nDry cap.\nOther work."]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const label = "Create instructions from this page";
  const start = file.getByRole("button", { name: label, exact: true });
  const dialog = page.getByRole("dialog", { name: label, exact: true });
  const steps = dialog.getByRole("textbox", { name: "Steps", exact: true });
  const title = dialog.getByLabel(/^Title/);
  return { file, start, dialog, steps, title };
}

test("select a PDF passage by keyboard, review the steps and keep each page's draft and citation", async ({ page }, info) => {
  const filename = `Passage keyboard ${info.project.name} ${Date.now()}.pdf`;
  const { file, start, dialog, steps, title } = await openManual(page, filename);
  const filePath = new URL(page.url()).pathname;
  await start.press("Enter");
  await title.fill("Cover care");
  await steps.fill("Inspect the cover while dry.");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await file.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await start.press("Enter");
  await expect(dialog).toHaveAccessibleDescription(`${filename} · page 2`);
  await expect(title).toBeEmpty();
  await expect(steps).toBeEmpty();
  const excerpt = "Rinse seal.\nDry cap.";
  await dialog.locator("summary", { hasText: "Choose text from page 2" }).press("Enter");
  const text = dialog.getByRole("textbox", { name: "Text on page 2", exact: true });
  await expect(text).toHaveValue(/^Rinse seal\.\nDry cap\.\nOther work\./);
  await text.focus();
  await text.press("ControlOrMeta+a");
  await text.press("ArrowLeft");
  for (let i = 0; i < excerpt.length; i++) await text.press("Shift+ArrowRight");
  await text.press("Tab");
  await expect(dialog.getByRole("button", { name: "Add selected text to steps" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(steps).toHaveValue(excerpt);
  await expect(steps).toBeFocused();
  await steps.fill(excerpt.replace("Dry cap.", "Dry cap thoroughly."));
  await title.fill("Seal care");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await file.getByRole("button", { name: "Previous", exact: true }).press("Enter");
  await start.press("Enter");
  await expect(title).toHaveValue("Cover care");
  await expect(steps).toHaveValue("Inspect the cover while dry.");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await file.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await start.press("Enter");
  await expect(title).toHaveValue("Seal care");
  await expect(steps).toHaveValue("Rinse seal.\nDry cap thoroughly.");
  await dialog.getByRole("button", { name: "Save instructions" }).press("Enter");
  const reader = page.getByRole("dialog", { name: "Procedure", exact: true });
  await expect(reader.getByText(/1\s*Rinse seal\.$/)).toBeVisible();
  await expect(reader.getByText(/2\s*Dry cap thoroughly\.$/)).toBeVisible();
  await expect(reader.getByText(/Other work\.|Inspect cap\.|Inspect the cover/)).toHaveCount(0);
  await expect(reader.getByRole("link", { name: `Open file for ${filename}` })).toHaveAttribute("href", `${filePath}?page=2`);
});

test("take only a selection contained in the displayed PDF text layer on toolbar click", async ({ page }, info) => {
  const filename = `Passage selection ${info.project.name} ${Date.now()}.pdf`;
  const { file, start, steps, dialog } = await openManual(page, filename);
  await file.getByRole("button", { name: "Next", exact: true }).press("Enter");
  const layer = file.locator('.textLayer[data-rendered-page="2"]');
  await expect(layer.getByText("Dry cap.", { exact: true })).toBeAttached();
  await layer.evaluate(element => {
    const range = document.createRange();
    const outside = element.closest('[role="dialog"]')!.querySelector("h1, h2")!;
    range.setStart(outside, 0);
    range.setEnd(element, element.childNodes.length);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await start.click();
  await expect(steps).toBeEmpty();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await layer.evaluate(element => {
    const lines = [...element.querySelectorAll("span")];
    const first = lines.find(line => line.textContent === "Rinse seal.")!.firstChild!;
    const second = lines.find(line => line.textContent === "Dry cap.")!.firstChild!;
    const range = document.createRange();
    range.setStart(first, 6);
    range.setEnd(second, 3);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await start.click();
  await expect(steps).toHaveValue("seal.\nDry");
  await expect(dialog).toHaveAccessibleDescription(`${filename} · page 2`);
});
