import { expect, test, type Locator, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block", reducedMotion: "reduce" });

async function openRoom(page: Page) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/house" });
  const browser = page.getByRole("complementary", { name: "Property browser" });
  await browser.getByRole("searchbox", { name: "Search the property" }).fill("Room A");
  await browser.getByRole("list", { name: "House items" }).getByRole("button", { name: /^Room A / }).click();
  await expect(page.getByRole("complementary", { name: "Inspector", exact: true })).toBeVisible();
}

test("House panel separators resize with the keyboard while the canvas keeps arrows", async ({ page, isMobile }) => {
  test.skip(isMobile, "Phone House uses drawers.");
  await page.setViewportSize({ width: 1400, height: 800 });
  await openRoom(page);
  for (const [label, panel, key, initial] of [
    ["Resize property panel", "Property browser", "ArrowRight", 256],
    ["Resize details panel", "Inspector", "ArrowLeft", 320],
  ] as const) {
    const handle = page.getByRole("separator", { name: label, exact: true });
    const pane = page.getByRole("complementary", { name: panel, exact: true });
    await expect(handle).toHaveAttribute("aria-valuenow", String(initial));
    const width = (await pane.boundingBox())!.width;
    await handle.focus();
    await handle.press(key);
    await expect(handle).toHaveAttribute("aria-valuenow", String(initial + 16));
    await expect(handle).toBeFocused();
    await expect.poll(async () => (await pane.boundingBox())!.width).toBe(width + 16);
  }
  const canvas = page.getByRole("application", { name: "House 3D view" });
  await canvas.focus();
  expect(await canvas.evaluate(element => element.dispatchEvent(new KeyboardEvent("keydown", {
    key: "ArrowRight", bubbles: true, cancelable: true,
  })))).toBe(false);
  await expect(canvas).toBeFocused();
});

test("House toolbar controls stay hit-testable with an inspector at narrow desktop widths", async ({ page, isMobile }) => {
  test.skip(isMobile, "Phone House uses drawers.");
  await page.route("**/api/house-model/fixture-house/placements", route => route.fulfill({
    json: { placements: [{
      id: "fixture-panel-sensor", modelId: "fixture-house", equipmentId: "fixture-panel-equipment",
      name: "Fixture panel sensor", position: [1, 0.8, 1], rotationYDeg: 0,
      floorId: "f-lower", roomId: "r-l-a", mount: { kind: "free", height: 0.8 },
      surfaceId: null, locationNote: "", photoId: null, entityId: null, symbol: "sensor", category: "other",
    }] },
  }));
  await page.setViewportSize({ width: 768, height: 720 });
  await openRoom(page);
  const inspector = page.getByRole("complementary", { name: "Inspector", exact: true });
  const toolbar = page.locator('[aria-label="View controls"]');
  const view = toolbar.getByRole("button", { name: "View", exact: true });
  const blockedControls = () => toolbar.getByRole("button").evaluateAll(buttons => buttons.flatMap(button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      const top = document.elementFromPoint(x + width / 2, y + height / 2);
      return button.contains(top) ? [] : [{
        control: button.getAttribute("aria-label") ?? button.textContent?.trim(),
        covering: top?.closest("aside")?.getAttribute("aria-label") ?? top?.tagName ?? "outside viewport",
      }];
  }));
  async function belowToolbar(panel: Locator) {
    await expect(panel).toBeVisible();
    await expect.poll(async () => {
      const box = (await panel.boundingBox())!;
      const bar = (await toolbar.boundingBox())!;
      const gap = box.y - bar.y - bar.height;
      return gap >= 4 && gap <= 16;
    }).toBe(true);
  }
  for (const width of [768, 824, 880, 1400]) {
    await page.setViewportSize({ width, height: 720 });
    await belowToolbar(inspector);
    await expect.poll(blockedControls, { message: `House toolbar hit targets at ${width}px` }).toEqual([]);
  }

  const browser = page.getByRole("complementary", { name: "Property browser" });
  const width = (await browser.boundingBox())!.width;
  await browser.getByRole("separator", { name: "Resize property panel" }).press("ArrowRight");
  await expect.poll(async () => (await browser.boundingBox())!.width).toBe(width + 16);
  await belowToolbar(inspector);
  await expect.poll(blockedControls).toEqual([]);

  await page.setViewportSize({ width: 768, height: 430 });
  await view.click();
  await expect(page.getByRole("dialog", { name: "View settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  const details = inspector.getByRole("region", { name: "Selected item details" });
  await expect.poll(() => details.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
  await details.focus();
  await details.press("PageDown");
  await expect.poll(() => details.evaluate(element => element.scrollTop)).toBeGreaterThan(0);

  await page.setViewportSize({ width: 768, height: 720 });
  await browser.getByRole("searchbox", { name: "Search the property" }).fill("Fixture panel sensor");
  await browser.getByRole("list", { name: "House items" }).getByRole("button", { name: /^Fixture panel sensor / }).click();
  await inspector.getByRole("button", { name: "Edit in 3D (E)", exact: true }).click();
  await expect(inspector.getByRole("heading", { name: "Edit in 3D", exact: true })).toBeVisible();
  await inspector.getByRole("button", { name: "Close inspector" }).click();
  const resume = page.getByRole("button", { name: "Resume details" });
  // The rail has its own internal padding but sits on the same toolbar-relative edge.
  await belowToolbar(resume);
  await expect.poll(blockedControls).toEqual([]);
  await resume.click();
  await belowToolbar(inspector);
  await expect(inspector.getByRole("heading", { name: "Edit in 3D", exact: true })).toBeVisible();
});

test("first-run 3D help leaves House controls reachable", async ({ page, isMobile }) => {
  if (!isMobile) await page.setViewportSize({ width: 768, height: 430 });
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/house" });
  if (isMobile) {
    const hint = page.getByRole("complementary", { name: "How to use the 3D view" });
    await expect(hint).toContainText("two fingers to pan or pinch to zoom");
    await hint.getByRole("button", { name: "Dismiss this hint" }).tap();
    await expect(hint).toBeHidden();
    return;
  }

  const toolbar = page.locator('[aria-label="View controls"]');
  const help = toolbar.getByRole("button", { name: "3D help", exact: true });
  await expect(help).toBeVisible();
  await toolbar.getByRole("button", { name: "View", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "View settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  const floor = page.getByRole("region", { name: "Floor focus" }).getByRole("button", { name: "Lower floor", exact: true });
  await floor.click();
  await expect(floor).toHaveAttribute("aria-pressed", "true");

  const guidance = page.getByRole("dialog", { name: "How to use the 3D view", exact: true });
  await help.press("Enter");
  await expect(guidance).toContainText("turn the house around");
  await guidance.getByRole("button", { name: "Dismiss this hint" }).press("Enter");
  await expect(guidance).toBeHidden();
  await expect(help).toBeFocused();
  await help.press("Enter");
  await expect(guidance).toBeVisible();
  await expect(guidance.getByRole("button", { name: "Dismiss this hint" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(help).toBeFocused();

  const canvas = page.getByRole("application", { name: "House 3D view" });
  await canvas.press("?");
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await shortcuts.evaluate(dialog => dialog.setAttribute("data-fixture-help", "same-dialog"));
  await shortcuts.getByRole("button", { name: "Show the “working the 3D view” hint again" }).press("Enter");
  await expect(shortcuts).toBeHidden();
  await expect(guidance).toHaveAttribute("data-fixture-help", "same-dialog");
  await expect(guidance.getByRole("button", { name: "Dismiss this hint" })).toBeVisible();
  await expect(guidance.getByRole("heading", { name: "How to use the 3D view" }).locator("span")).toBeFocused();
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Tab");
    await expect.poll(() => guidance.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("v");
  await page.keyboard.press("Escape");
  await expect(guidance).toBeHidden();
  await expect(canvas).toBeFocused();
  await expect(page.getByRole("radio", { name: "Browse (C)", exact: true })).toHaveAttribute("aria-checked", "true");
});

// Wheel input is exercised in a browser context created at its final size, so native
// hit testing and DOM geometry use the same headless Chromium viewport throughout.
test.describe("Short desktop inspector", () => {
  test.use({ viewport: { width: 768, height: 430 } });
  test("scrolls a selected room with the mouse wheel", async ({ page, isMobile }) => {
    test.skip(isMobile, "Phone House uses drawers.");
    await openRoom(page);
    const details = page.getByRole("region", { name: "Selected item details" });
    await expect.poll(() => details.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
    await expect.poll(() => details.evaluate(element => element.scrollTop)).toBe(0);
    await details.hover();
    await page.mouse.wheel(0, 240);
    await expect.poll(() => details.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  });
});
