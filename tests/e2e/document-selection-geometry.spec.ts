import { expect, test, type Locator } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

/** Compare a native text selection with independently painted black ink on a one-line white page. */
async function assertSelectionCoversInk(span: Locator, angle: number) {
  const horizontal = angle % 180 === 0;
  await expect(async () => {
    const geometry = await span.evaluate((element, horizontal) => {
      const layer = element.closest(".textLayer")!;
      const canvas = layer.parentElement!.querySelector("canvas")!;
      const paper = canvas.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const line = range.getBoundingClientRect();

      // Sample at most 400 × 400 pixels regardless of zoom or phone device pixel ratio.
      const sample = document.createElement("canvas");
      const ratio = Math.min(1, 400 / Math.max(canvas.width, canvas.height));
      sample.width = Math.max(1, Math.round(canvas.width * ratio));
      sample.height = Math.max(1, Math.round(canvas.height * ratio));
      const ctx = sample.getContext("2d")!;
      ctx.drawImage(canvas, 0, 0, sample.width, sample.height);
      const { data } = ctx.getImageData(0, 0, sample.width, sample.height);
      let xMin = sample.width, xMax = -1, yMin = sample.height, yMax = -1;
      for (let y = 0; y < sample.height; y++) {
        for (let x = 0; x < sample.width; x++) {
          const i = (y * sample.width + x) * 4;
          if (data[i]! > 150 || data[i + 3]! < 128) continue;
          xMin = Math.min(xMin, x); xMax = Math.max(xMax, x);
          yMin = Math.min(yMin, y); yMax = Math.max(yMax, y);
        }
      }
      if (xMax < xMin || yMax < yMin) throw new Error("The PDF page has no painted ink yet");
      const sx = paper.width / sample.width, sy = paper.height / sample.height;
      const left = paper.left + xMin * sx, right = paper.left + (xMax + 1) * sx;
      const top = paper.top + yMin * sy, bottom = paper.top + (yMax + 1) * sy;
      const inkLength = horizontal ? right - left : bottom - top;
      const inkThickness = horizontal ? bottom - top : right - left;
      return {
        rotation: layer.getAttribute("data-main-rotation"),
        startDrift: Math.abs(horizontal ? line.left - left : line.top - top) / inkLength,
        endDrift: Math.abs(horizontal ? line.right - right : line.bottom - bottom) / inkLength,
        centerDrift: Math.abs(horizontal ? line.top + line.bottom - top - bottom : line.left + line.right - left - right) / (2 * inkThickness),
        relativeThickness: (horizontal ? line.height : line.width) / inkThickness,
      };
    }, horizontal);
    expect(geometry.rotation).toBe(String(angle));
    expect(geometry.startDrift).toBeLessThan(0.04);
    expect(geometry.endDrift).toBeLessThan(0.04);
    expect(geometry.centerDrift).toBeLessThan(0.35);
    // The font's selectable line box includes some space above/below the glyphs.
    expect(geometry.relativeThickness).toBeGreaterThan(0.85);
    expect(geometry.relativeThickness).toBeLessThan(1.9);
  }).toPass({ timeout: 5000 });
}

test("native selection follows the printed manual through zoom and all page orientations", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const phrase = "Read the entire filter label.";
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: `Selection alignment ${info.project.name} ${Date.now()}.pdf`, mimeType: "application/pdf",
    buffer: syntheticPdf([phrase], 90, 2),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  const span = reader.locator('.textLayer[data-rendered-page="1"]').getByText(phrase, { exact: true });
  await reader.getByRole("button", { name: "View options", exact: true }).click();
  await assertSelectionCoversInk(span, 90);
  const canvas = reader.getByLabel("PDF page 1", { exact: true });
  const initialWidth = await canvas.evaluate(el => el.getBoundingClientRect().width);
  await reader.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect.poll(() => canvas.evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(initialWidth * 1.15);
  await assertSelectionCoversInk(span, 90);
  for (const angle of [180, 270, 0]) {
    await reader.getByRole("button", { name: "Rotate", exact: true }).click();
    await assertSelectionCoversInk(span, angle);
  }
  await expect(reader.getByRole("link", { name: "Schedule selected text", exact: true })).toBeVisible();
});
