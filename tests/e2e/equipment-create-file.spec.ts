import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("stage a manual or nameplate locally, keep the room draft and confirm a lost equipment save once", async ({ page, context }, info) => {
  await context.setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment" });
  const result = await page.request.get("/api/search", { params: { q: "Room A", kind: "rooms" } });
  const { groups } = await result.json() as { groups: { hits: { id: string; label: string }[] }[] };
  const room = groups.flatMap(group => group.hits).find(hit => hit.label === "Room A")!;
  const directory = `/equipment?location=${encodeURIComponent(room.id)}`;
  await page.goto(directory);
  const add = page.getByRole("link", { name: "Add equipment in Room A", exact: true });
  await add.press("Enter");
  const form = page.getByRole("dialog", { name: "New equipment from Room A" });
  const stamp = `${info.project.name} ${Date.now()}`;
  const name = `Gauge ${stamp}`;
  const file = `Gauge label ${stamp}.png`;
  const color = createHash("sha256").update(stamp).digest("hex").slice(0, 6);
  const pixels = await sharp({ create: { width: 32, height: 24, channels: 3, background: `#${color}` } }).png().toBuffer();
  const requests: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let committed!: (id: string) => void;
  const saved = new Promise<string>(resolve => { committed = resolve; });
  await page.route("**/api/upload", async route => {
    requests.push(route.request().method());
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    if (requests.length !== 1) return route.fulfill({ response });
    committed((await response.json()).assetId);
    await hold;
    await route.abort();
  });
  const attachment = form.locator("summary").filter({ hasText: "Manual or nameplate" });
  await attachment.press("Enter");
  await form.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: "Unused guide.pdf", mimeType: "application/pdf", buffer: syntheticPdf([stamp]),
  });
  await form.getByRole("button", { name: "Remove selected file" }).press("Enter");
  await expect(attachment).not.toContainText("Unused guide.pdf");
  page.once("dialog", dialog => dialog.accept());
  await form.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await expect(form).toBeHidden();
  expect(requests).toEqual([]);
  await add.press("Enter");
  if (!(await form.getByLabel("Choose nameplate photo", { exact: true }).isVisible())) await attachment.press("Enter");
  await form.getByLabel("Choose nameplate photo", { exact: true }).setInputFiles({ name: file, mimeType: "image/png", buffer: pixels });
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.getByRole("combobox", { name: /^Category/ }).press("Enter");
  await page.getByRole("option", { name: "Plumbing", exact: true }).click();
  await form.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(form).toBeHidden();
  await add.press("Enter");
  await expect(attachment).toContainText(file);
  await expect(form.getByRole("combobox", { name: "Location", exact: true })).toContainText("Room A");
  expect(requests).toEqual([]);

  await form.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  let assetId: string;
  try {
    assetId = await saved;
    await expect(form.getByRole("textbox", { name: /^Name/ })).toBeDisabled();
    await expect(form.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  } finally { release(); }
  await form.getByRole("button", { name: "Confirm equipment save", exact: true }).press("Enter");
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(unit.getByRole("heading", { name, exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/equipment/${assetId}`);
  await unit.getByRole("tab", { name: "Documents", exact: true }).click();
  const row = unit.getByRole("listitem").filter({ hasText: file });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Nameplate");
  await row.scrollIntoViewIfNeeded();
  await expect(row.locator("img")).toHaveAttribute("src", /\?v=thumb$/);
  await unit.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(url => url.pathname + url.search === directory);
  const matches = page.getByRole("main").getByRole("link", { name: new RegExp(name) });
  await expect(matches).toHaveCount(1);
  await expect(matches).toContainText("Plumbing");
  expect(requests).toHaveLength(2);
});

test("finishing an upload after Close updates the equipment list and leaves the member there", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment" });
  const opener = page.getByRole("link", { name: "Add equipment", exact: true });
  await opener.press("Enter");
  const form = page.getByRole("dialog", { name: "New equipment", exact: true });
  const name = `Last-minute fixture ${info.project.name} ${Date.now()}`;
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.locator("summary").filter({ hasText: "Manual or nameplate" }).press("Enter");
  await form.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: `${name}.pdf`, mimeType: "application/pdf", buffer: syntheticPdf([name]),
  });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let committed!: (id: string) => void;
  const saved = new Promise<string>(resolve => { committed = resolve; });
  await page.route("**/api/upload", async route => {
    const response = await route.fetch();
    committed((await response.json()).assetId);
    await hold;
    await route.fulfill({ response });
  });
  await form.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  let assetId: string;
  try {
    assetId = await saved;
    await form.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(form).toBeHidden();
    await expect(page).toHaveURL(/\/equipment$/);
    await expect(opener).toBeFocused();
  } finally { release(); }
  await expect(page.getByText("1 unsaved draft", { exact: true })).toBeHidden();
  const link = page.getByRole("main").getByRole("link", { name: new RegExp(name) });
  await expect(link).toHaveAttribute("href", `/equipment/${assetId}`);
  await expect(page).toHaveURL(/\/equipment$/);
  await expect(page.getByRole("dialog", { name: "Equipment", exact: true })).toHaveCount(0);
  await expect(opener).toBeFocused();
});
