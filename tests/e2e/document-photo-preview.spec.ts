import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("photo searches load small previews and a failed thumbnail still opens the full drawing", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const stamp = Date.now();
  const filename = `Survey photo ${info.project.name} ${stamp}.png`;
  const color = (stamp % 0x1000000).toString(16).padStart(6, "0");
  const buffer = await sharp({ create: { width: 1200, height: 900, channels: 3, background: `#${color}` } }).png().toBuffer();
  const upload = await page.request.post("/api/upload", { multipart: { file: { name: filename, mimeType: "image/png", buffer } } });
  expect(upload.ok()).toBe(true);
  const { id } = await upload.json() as { id: string };
  const path = `/api/attachments/${id}`;
  const results = `/documents?q=${encodeURIComponent(filename)}`;
  await page.goto(results);
  const row = page.getByRole("link", { name: new RegExp(filename) });
  const thumb = row.locator("img");
  await expect(thumb).toHaveAttribute("src", path + "?v=thumb");
  await expect.poll(() => thumb.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(400);

  await page.route(path + "?v=thumb", route => route.abort());
  await page.reload();
  await expect(row.getByText("Preview unavailable")).toBeVisible();
  await expect(row.locator("a, button, [tabindex='0']")).toHaveCount(0);
  await row.press("Enter");
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  const photo = reader.getByRole("img", { name: filename, exact: true });
  await expect(photo).toHaveAttribute("src", path + "?v=web");
  await expect.poll(() => photo.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1200);
});
