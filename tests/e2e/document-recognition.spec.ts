import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });
const recognitionUrl = "**/api/attachments/*/recognized-text";

test.beforeEach(() => {
  test.skip(process.platform !== "darwin", "The local text reader requires macOS.");
  const dist = process.env.VH_DIST_DIR ?? ".next-e2e";
  const binary = path.resolve(__dirname, "../../dist", dist === ".next-e2e" ? "native-e2e" : "native", "document-ocr");
  if (!existsSync(binary)) {
    test.skip(spawnSync("/usr/bin/xcode-select", ["--print-path"], { stdio: "ignore" }).status !== 0,
      "The reader requires its local helper or Apple Command Line Tools to build it.");
  }
  // A configured Mac must catch a missing or unusable e2e build.
  accessSync(binary, constants.X_OK);
});

async function openLibrary(page: Page, next: string) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next });
  const session = await page.request.get("/api/auth/get-session");
  return (await session.json()).user.id as string;
}

test("reads a synthetic label with the installed local engine through the private document reader", async ({ page, request }, info) => {
  test.setTimeout(90_000);
  const accountId = await openLibrary(page, "/documents");
  const stamp = Date.now();
  const filename = `Bench label ${info.project.name} ${stamp}.png`;
  // Upload pixels only. The corner color keeps the two browser fixtures distinct.
  const color = (stamp % 0x1000000).toString(16).padStart(6, "0");
  const raster = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="180">
    <rect width="100%" height="100%" fill="white"/><rect width="2" height="2" fill="#${color}"/>
    <text x="50" y="115" font-family="Helvetica, sans-serif" font-size="66" fill="black">FILTER SERIAL 47129</text>
  </svg>`)).png().toBuffer();
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({ name: filename, mimeType: "image/png", buffer: raster });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(reader.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const fileId = new URL(page.url()).pathname.split("/").at(-1);
  const endpoint = `/api/attachments/${fileId}/recognized-text`;
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === endpoint && res.request().method() === "POST", { timeout: 70_000 }),
    reader.getByRole("button", { name: "Read text from photo", exact: true }).press("Enter"),
  ]);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("private, no-store");
  expect(response.headers()["content-type"]).toContain("application/json");
  expect(response.request().postDataJSON()).toEqual({ expectedAccountId: accountId, page: null });
  await expect(reader.getByRole("textbox", { name: "Recognized text from photo" })).toHaveValue(/FILTER\s+SERIAL\s+47129/i);

  const unauthenticated = await request.post(endpoint, { data: { expectedAccountId: accountId, page: null } });
  expect(unauthenticated.status()).toBe(401);
  expect(await unauthenticated.json()).toEqual({ error: "unauthorized" });
  const changedAccount = await page.request.post(endpoint, { data: { expectedAccountId: "previous-fixture-account", page: null } });
  expect(changedAccount.status()).toBe(403);
  expect(changedAccount.headers()["cache-control"]).toContain("private, no-store");
  expect(await changedAccount.json()).toEqual({ error: "recognition_account_changed" });
});

test("read a PDF page image with a selectable footer and append a checked passage to its instructions", async ({ page }, info) => {
  const accountId = await openLibrary(page, "/documents?category=manuals");
  const filename = `Scanned care ${info.project.name} ${Date.now()}.pdf`;
  const requests: { path: string; input: unknown }[] = [];
  const passage = "Clean the\nfilter.";
  const recognized = passage + "\nLabel 7O1.";
  await page.route(recognitionUrl, async route => {
    requests.push({ path: new URL(route.request().url()).pathname, input: route.request().postDataJSON() });
    await route.fulfill({ json: { text: recognized } });
  });
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename, "Page 2"], 90),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const filePath = new URL(page.url()).pathname;
  const fileId = filePath.split("/").at(-1);
  const formName = "Create instructions from this page";
  const creator = page.getByRole("dialog", { name: formName, exact: true });
  const steps = creator.getByRole("textbox", { name: "Steps", exact: true });
  await file.getByRole("button", { name: "Next", exact: true }).click();
  await expect.poll(() => file.getByLabel("PDF page 2", { exact: true }).evaluate(el => {
    const canvas = el as HTMLCanvasElement;
    return canvas.width / canvas.height;
  })).toBeCloseTo(4 / 3, 1);
  await file.getByRole("button", { name: formName }).click();
  await creator.getByLabel(/^Title/).fill("Filter care");
  await steps.fill("Turn the unit off.");
  await creator.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(requests).toEqual([]);

  await file.locator("summary", { hasText: /^Page text$/ }).press("Enter");
  await file.getByRole("button", { name: "Read text from page image", exact: true }).click();
  const passageField = file.getByRole("textbox", { name: "Recognized text from page 2" });
  await expect(passageField).toHaveValue(recognized);
  await expect(passageField).toHaveAttribute("rows", "5");
  expect(requests).toEqual([{ path: `/api/attachments/${fileId}/recognized-text`, input: { page: 2, expectedAccountId: accountId } }]);
  await file.getByRole("button", { name: formName }).click();
  await expect(creator).toHaveAccessibleDescription(`${filename} · page 2`);
  await expect(steps).toHaveValue("Turn the unit off.");
  const text = creator.getByRole("textbox", { name: "Recognized text from page 2" });
  await text.focus();
  await text.press("ControlOrMeta+a");
  await text.press("ArrowLeft");
  for (let i = 0; i < passage.length; i++) await text.press("Shift+ArrowRight");
  await text.press("Tab");
  await expect(creator.getByRole("button", { name: "Add one step per line" })).toBeVisible();
  await expect(creator.getByRole("button", { name: "Add as one step" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(steps).toHaveValue("Turn the unit off.\nClean the filter.");
  await expect(steps).toBeFocused();
  await creator.getByRole("button", { name: "Save instructions" }).click();
  const procedure = page.getByRole("dialog", { name: "Procedure", exact: true });
  await expect(procedure.getByRole("link", { name: `Open file for ${filename}` })).toHaveAttribute("href", `${filePath}?page=2`);
  await expect(procedure.getByText(/2\s*Clean the filter\./)).toBeVisible();
  await expect(procedure.getByText(/Label 7O1/)).toHaveCount(0);
});

test("read a nameplate from Equipment, retry after a busy response and copy the serial without authoring", async ({ page }, info) => {
  const accountId = await openLibrary(page, "/equipment");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (value: string) => { document.documentElement.dataset.fixtureClipboard = value; },
    } });
  });
  const requests: unknown[] = [];
  await page.route(recognitionUrl, async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) await route.fulfill({ status: 409, json: { error: "recognition_busy" } });
    else await route.fulfill({ json: { text: "S/N O17I" } });
  });
  await page.getByRole("link", { name: /^Yard lamp\b/ }).click();
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await unit.getByRole("tab", { name: "Documents", exact: true }).click();
  await unit.getByRole("combobox", { name: "File type", exact: true }).click();
  await page.getByRole("option", { name: "Nameplate", exact: true }).click();
  const filename = `Nameplate read ${info.project.name} ${Date.now()}.png`;
  const stamp = Date.now() % 0x1000000;
  const buffer = await sharp({ create: { width: 48, height: 24, channels: 3, background: "#" + stamp.toString(16).padStart(6, "0") } }).png().toBuffer();
  await unit.getByLabel("Choose a manual, nameplate photo or other document").setInputFiles({ name: filename, mimeType: "image/png", buffer });
  await expect(unit.getByRole("button", { name: "Read text from photo" })).toHaveCount(0);
  await unit.getByRole("link", { name: filename, exact: true }).click();
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const read = file.getByRole("button", { name: "Read text from photo", exact: true });
  expect(requests).toEqual([]);
  await read.click();
  await expect(file.getByRole("alert")).toContainText("Text recognition is busy");
  await read.click();
  const text = file.getByRole("textbox", { name: "Recognized text from photo" });
  await expect(text).toHaveValue("S/N O17I");
  await expect(text).toHaveAttribute("rows", "2");
  expect(await text.evaluate(el => el.getBoundingClientRect().height < 80 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
  await expect(text).toHaveAccessibleDescription(touch ? /Touch and hold/ : /Shift and the arrow keys/);
  await text.focus();
  // End scrolls the viewport on macOS. Collapse a full selection at the last character.
  await text.press("ControlOrMeta+a");
  await text.press("ArrowRight");
  for (let i = 0; i < 4; i++) await text.press("Shift+ArrowLeft");
  await file.getByRole("button", { name: "Copy selected text", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-fixture-clipboard", "O17I");
  await text.evaluate(field => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => {
        // A permission prompt can move focus and collapse a selection before rejection.
        (field as HTMLTextAreaElement).setSelectionRange(0, 0);
        throw new DOMException("Permission denied", "NotAllowedError");
      },
    } });
  });
  await file.getByRole("button", { name: "Copy selected text", exact: true }).click();
  await expect(file.getByRole("status").filter({ hasText: "Use your device’s Copy command" })).toBeVisible();
  await expect(text).toBeFocused();
  expect(await text.evaluate(node => {
    const field = node as HTMLTextAreaElement;
    return field.value.slice(field.selectionStart, field.selectionEnd);
  })).toBe("O17I");
  expect(requests).toEqual([{ page: null, expectedAccountId: accountId }, { page: null, expectedAccountId: accountId }]);
  const creator = page.getByRole("dialog", { name: "Create instructions from this file" });
  await expect(creator).toHaveCount(0);
  const filePath = new URL(page.url()).pathname;
  await file.getByRole("button", { name: "Create instructions from this file" }).click();
  await expect(creator.getByRole("textbox", { name: "Steps", exact: true })).toBeEmpty();
  await creator.getByLabel(/^Title/).fill("Check this label");
  const source = creator.getByRole("textbox", { name: "Recognized text from photo" });
  await source.focus();
  await source.press("ControlOrMeta+a");
  await creator.getByRole("button", { name: "Add selected text to steps" }).click();
  await creator.getByRole("button", { name: "Save instructions" }).click();
  const procedure = page.getByRole("dialog", { name: "Procedure", exact: true });
  await expect(procedure.getByRole("link", { name: `Open file for ${filename}` })).toHaveAttribute("href", filePath);
});

test("a late result and an account change cannot put another page’s words into the open draft", async ({ page }, info) => {
  const accountId = await openLibrary(page, "/documents");
  const began = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  await page.route(recognitionUrl, async route => {
    const input = route.request().postDataJSON();
    expect(input.expectedAccountId).toBe(accountId);
    if (input.page === 1) {
      began.resolve();
      await release.promise;
      try { await route.fulfill({ json: { text: "Earlier page only" } }); } finally { done.resolve(); }
    } else {
      await route.fulfill({ status: 403, json: { error: "recognition_account_changed" } });
    }
  });
  const filename = `Interrupted scan ${info.project.name} ${Date.now()}.pdf`;
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename, ""]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename })).toBeVisible();
  await page.clock.install();
  await file.locator("summary", { hasText: /^Page text$/ }).press("Enter");
  await file.getByRole("button", { name: "Read text from page image", exact: true }).click();
  const waiting = file.getByRole("status").filter({ hasText: "Reading on the home server" });
  try {
    await began.promise;
    await expect(waiting).toHaveCount(0);
    await page.clock.fastForward(4100);
    await expect(waiting).toBeVisible();
    await file.getByRole("button", { name: "Next", exact: true }).click();
    await expect(file.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  } finally { release.resolve(); }
  await done.promise;
  await expect(waiting).toHaveCount(0);
  await expect(file.getByRole("textbox", { name: /Recognized text/ })).toHaveCount(0);
  await file.getByRole("button", { name: "Create instructions from this page" }).click();
  const draft = page.getByRole("dialog", { name: "Create instructions from this page" });
  const steps = draft.getByRole("textbox", { name: "Steps", exact: true });
  await steps.fill("Keep the step I wrote.");
  await draft.getByRole("button", { name: "Read text from this page" }).click();
  await expect(draft.getByRole("alert")).toContainText("Sign back into the account that opened this file");
  await expect(steps).toHaveValue("Keep the step I wrote.");
  await expect(draft.getByRole("textbox", { name: /Recognized text/ })).toHaveCount(0);
});

test("read a service record’s attached scan without opening a procedure", async ({ page }, info) => {
  const accountId = await openLibrary(page, "/documents");
  const number = `Scanned invoice ${info.project.name} ${Date.now()}`;
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  await page.getByLabel("Document number", { exact: true }).fill(number);
  await page.getByRole("combobox", { name: /^Equipment, booking or completed work/ }).click();
  await page.getByRole("searchbox", { name: "Search options" }).fill("Yard lamp");
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await page.getByLabel("Choose service document file", { exact: true }).setInputFiles({
    name: `${number}.pdf`, mimeType: "application/pdf", buffer: syntheticPdf([number]),
  });
  await page.getByRole("button", { name: "Save service record", exact: true }).click();
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: number, exact: true })).toBeVisible();
  const recordId = new URL(page.url()).pathname.split("/").at(-1);
  let requestPath = "";
  await page.route(recognitionUrl, async route => {
    requestPath = new URL(route.request().url()).pathname;
    expect(route.request().postDataJSON()).toEqual({ page: 1, expectedAccountId: accountId });
    await route.fulfill({ json: { text: "" } });
  });
  await file.locator("summary", { hasText: /^Page text$/ }).press("Enter");
  await file.getByRole("button", { name: "Read text from page image", exact: true }).click();
  await expect(file.getByText("No text was recognized on this page.", { exact: true })).toBeVisible();
  expect(requestPath).toMatch(/^\/api\/attachments\/[^/]+\/recognized-text$/);
  expect(requestPath).not.toContain(`/${recordId}/`);
  await expect(file.getByRole("button", { name: /Create instructions/ })).toHaveCount(0);
});

test("Quest reads one linked scan on demand with the local engine and rejects a moved marker", async ({ page, request }, info) => {
  test.setTimeout(90_000);
  const accountId = await openLibrary(page, "/equipment/new");
  const name = `Scan reader ${info.project.name} ${Date.now()}`;
  const form = page.getByRole("dialog", { name: "New equipment", exact: true });
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Equipment", exact: true }).getByRole("heading", { name, exact: true })).toBeVisible();
  const equipmentId = new URL(page.url()).pathname.split("/").at(-1)!;
  const color = (Date.now() % 0x1000000).toString(16).padStart(6, "0");
  const buffer = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="180">
    <rect width="100%" height="100%" fill="white"/><rect width="2" height="2" fill="#${color}"/>
    <text x="50" y="115" font-family="Helvetica, sans-serif" font-size="66" fill="black">FILTER GUIDE 37129</text>
  </svg>`)).png().toBuffer();
  const upload = await page.request.post("/api/upload", { multipart: {
    file: { name: name + ".png", mimeType: "image/png", buffer }, equipmentId, equipmentRole: "manual", kind: "manual",
  } });
  expect(upload.status()).toBe(201);
  const { id } = await upload.json();
  const base = "/api/house-model/fixture-house";
  const { fingerprint } = await (await page.request.get(`${base}/status`)).json();
  const marker = randomUUID();
  const place = async (x: number) => {
    const saved = await page.request.put(`${base}/placements`, { data: {
      fingerprint, viewMode: "normal", placement: { id: marker, equipmentId, placementKind: "body",
        floorId: "f-lower", roomId: "r-l-a", position: [x, 0.8, 1] },
    } });
    expect(saved.ok()).toBe(true);
  };
  await place(1);
  const { placements } = await (await page.request.get(`${base}/placements`)).json();
  const revision = placements.find((p: { id: string }) => p.id === marker).placementRevision;
  const url = `${base}/headset/equipment/${marker}/care?revision=${revision}&manual=${id}&page=1`;
  expect((await (await page.request.get(url)).json()).manual).toMatchObject({ canRecognize: true, text: "" });
  const read = { data: { recognize: true }, timeout: 70_000 };
  expect((await request.post(url, read)).status()).toBe(401);
  const result = await page.request.post(url, read);
  expect(result.ok()).toBe(true);
  expect(result.headers()["cache-control"]).toContain("no-store");
  expect(await result.json()).toMatchObject({ accountId, equipmentId, placementRevision: revision,
    manual: { id, recognized: true, text: expect.stringMatching(/FILTER GUIDE 37129/i) } });
  await place(1.3);
  expect((await page.request.post(url, read)).status()).toBe(409);
});
