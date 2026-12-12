import { expect, test, type Locator } from "@playwright/test";
import { existsSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function selectPdfLines(layer: Locator, from: string, to: string) {
  await expect(layer.getByText(to, { exact: true })).toBeAttached();
  await layer.evaluate((element, [first, last]) => {
    const spans = [...element.querySelectorAll("span")];
    const start = spans.find(span => span.textContent === first)?.firstChild;
    const end = spans.find(span => span.textContent === last)?.firstChild;
    if (!start || !end) throw new Error("Missing synthetic text layer");
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end.textContent?.length ?? 0);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, [from, to]);
}

test("use reviewed PDF wording for a schedule and keep an existing title when revisiting its page", async ({ page, context, isMobile }, info) => {
  test.setTimeout(90_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const filename = `Two checks ${info.project.name} ${Date.now()}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf",
    buffer: syntheticPdf([`Overview\n${filename}`, "Check the seal\nafter replacement.\nInspect the flange."]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename })).toBeVisible();
  const fileId = new URL(page.url()).pathname.split("/").at(-1)!;
  const secondPage = (url: URL) => url.pathname === `/documents/${fileId}` && url.searchParams.get("page") === "2";
  const turn = Promise.withResolvers<void>();
  await page.route(secondPage, async route => { await turn.promise; await route.continue(); }, { times: 1 });
  try {
    await file.getByRole("button", { name: "Next", exact: true }).press("Enter");
    await expect(file.getByText("Turning page…", { exact: true })).toBeVisible();
    await expect(file.getByRole("link", { name: "Schedule maintenance from this page" })).toHaveCount(0);
  } finally { turn.resolve(); }
  const layer = file.locator('.textLayer[data-rendered-page="2"]');
  const useSelection = file.getByRole("link", { name: "Schedule selected text", exact: true });
  await selectPdfLines(layer, "Check the seal", "after replacement.");
  await expect(useSelection).toBeVisible();
  const options = file.getByRole("button", { name: "View options" });
  if (isMobile) await options.tap(); else await options.click();
  await expect(file.getByRole("link", { name: "Download", exact: true })).toBeVisible();
  await expect(useSelection).toBeVisible();
  if (isMobile) await useSelection.tap(); else await useSelection.click();
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename} · page 2` });
  const title = draft.getByLabel(/^What needs doing/);
  await expect(title).toHaveValue("Check the seal after replacement.");
  const url = new URL(page.url());
  expect([...url.searchParams]).toEqual([["filePage", `${fileId}:2`]]);
  expect(url.hash).toBe("");
  expect(await page.evaluate(words => [location.href, JSON.stringify(history.state), ...Object.values(sessionStorage), ...Object.values(localStorage)]
    .some(value => typeof value === "string" && value.includes(words)), "Check the seal after replacement.")).toBe(false);
  const copied = await context.newPage();
  await copied.goto(url.href);
  await expect(copied.getByLabel(/^What needs doing/)).toBeEmpty();
  await copied.close();
  await page.bringToFront();

  // The programmatic title alone must park even before the member types in the form.
  await draft.getByRole("link", { name: `${filename} · page 2` }).press("Enter");
  await file.getByRole("button", { name: "Back to schedule draft" }).press("Enter");
  await expect(title).toHaveValue("Check the seal after replacement.");
  await title.fill("My seal check");
  const source = draft.getByRole("link", { name: `${filename} · page 2` });
  for (const replace of [false, true]) {
    await source.press("Enter");
    await selectPdfLines(layer, "Inspect the flange.", "Inspect the flange.");
    await useSelection.click();
    await expect(title).toHaveValue("My seal check");
    const review = draft.getByRole("group", { name: "Selected text for the schedule title" });
    await expect(review).toContainText("Inspect the flange.");
    await review.getByRole("button", { name: replace ? "Replace title with selected text" : "Keep my title" }).press("Enter");
    await expect(title).toHaveValue(replace ? "Inspect the flange." : "My seal check");
  }

  await source.press("Enter");
  await file.getByRole("button", { name: "Previous", exact: true }).press("Enter");
  await file.getByRole("link", { name: "Schedule maintenance from this page", exact: true }).press("Enter");
  const first = page.getByRole("dialog", { name: `Schedule from ${filename} · page 1` });
  await expect(first.getByLabel(/^What needs doing/)).toBeEmpty();
});

test("offer the selected interval, keep each page's edits, and save only the reviewed schedule", async ({ page, context }, info) => {
  test.setTimeout(90_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const filename = `Filter service ${info.project.name} ${Date.now()}.pdf`;
  const firstText = "Clean the filter every three weeks.";
  const secondText = "Every 2 years, inspect the valve.";
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([`${firstText}\n${filename}`, secondText]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  const draft = (n: number) => page.getByRole("dialog", { name: `Schedule from ${filename} · page ${n}` });
  const source = (n: number) => draft(n).getByRole("link", { name: `${filename} · page ${n}` });
  const every = (n: number) => draft(n).getByRole("spinbutton", { name: /^Every/ });
  const choice = (n: number) => draft(n).getByRole("button", { name: /^Use .* after each completion$/ });
  async function scheduleSelected(n: number, words: string) {
    await selectPdfLines(reader.locator(`.textLayer[data-rendered-page="${n}"]`), words, words);
    await reader.getByRole("link", { name: "Schedule selected text", exact: true }).click();
  }
  await scheduleSelected(1, firstText);
  await expect(choice(1)).toHaveText("Use 3 weeks after each completion");
  await expect(every(1)).toBeEmpty();
  await expect(draft(1).getByText("The interval must be a whole number of at least 1.", { exact: true })).toHaveCount(0);
  await expect(draft(1).getByRole("combobox", { name: /^Unit/ })).toHaveText("months");
  const fresh = await context.newPage();
  await fresh.goto(page.url());
  await expect(fresh.getByLabel(/^What needs doing/)).toBeEmpty();
  await expect(fresh.getByRole("button", { name: /^Use .* after each completion$/ })).toHaveCount(0);
  await fresh.close();
  await page.bringToFront();

  await source(1).press("Enter");
  await reader.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await scheduleSelected(2, secondText);
  await expect(choice(2)).toHaveText("Use 2 years after each completion");
  await draft(2).getByRole("combobox", { name: /^Unit/ }).click();
  await page.getByRole("option", { name: "days", exact: true }).click();
  await source(2).press("Enter");
  await scheduleSelected(2, secondText);
  await expect(draft(2).getByRole("combobox", { name: /^Unit/ })).toHaveText("days");
  await expect(choice(2)).toHaveCount(0);
  await every(2).fill("0");
  await expect(every(2)).toHaveValue("0");
  await expect(draft(2).getByText("The interval must be a whole number of at least 1.", { exact: true })).toBeVisible();
  await every(2).fill("4");
  await every(2).fill("");
  await source(2).press("Enter");
  await scheduleSelected(2, secondText);
  await expect(every(2)).toBeEmpty();
  await expect(choice(2)).toHaveCount(0);

  await source(2).press("Enter");
  await reader.getByRole("button", { name: "Previous", exact: true }).press("Enter");
  await scheduleSelected(1, firstText);
  await choice(1).press("Enter");
  await expect(every(1)).toHaveValue("3");
  await expect(draft(1).getByRole("combobox", { name: /^Unit/ })).toHaveText("weeks");
  await expect(draft(1).getByRole("radiogroup", { name: "Starting point" }).getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(draft(1).getByRole("button", { name: "Create schedule", exact: true })).toBeDisabled();
  await every(1).fill("4");
  await draft(1).getByRole("combobox", { name: /^Where the work applies/ }).click();
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await draft(1).getByRole("radio", { name: /^Start today/ }).check();
  await draft(1).getByRole("button", { name: "Create schedule", exact: true }).press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: firstText, exact: true })).toBeVisible();
  await expect(plan.getByText("Every 4 weeks after completion", { exact: true })).toBeVisible();
});

test("use just the keyboard-selected OCR wording, leaving an ambiguous calendar and starting date open", async ({ page }, info) => {
  // The page exposes the local reader only when its configured helper exists. Its response is stubbed here.
  const dist = process.env.VH_DIST_DIR ?? ".next-e2e";
  const helper = path.resolve(__dirname, "../../dist", dist === ".next-e2e" ? "native-e2e" : "native", "document-ocr");
  test.skip(process.platform !== "darwin" || !existsSync(helper), "Local recognition is unavailable");
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents" });
  const stamp = Date.now();
  const filename = `Service label ${info.project.name} ${stamp}.png`;
  const tint = (stamp % 0x1000000).toString(16).padStart(6, "0");
  const data = await sharp({ create: { width: 40, height: 24, channels: 3, background: `#${tint}` } }).png().toBuffer();
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({ name: filename, mimeType: "image/png", buffer: data });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename })).toBeVisible();
  const phrase = "Every May\nor after replacement";
  const text = `${phrase}\nSerial: FAKE-4712\n${"overlong ".repeat(30)}.\nVaihda suodattimet kuuden kuukauden välein.`;
  let reads = 0;
  await page.route("**/api/attachments/*/recognized-text", async route => {
    reads++;
    await route.fulfill({ json: { text } });
  });
  await file.getByRole("button", { name: "Read text from photo" }).press("Enter");
  const result = file.getByRole("textbox", { name: "Recognized text from photo" });
  const useSelection = file.getByRole("link", { name: "Schedule selected text", exact: true });
  await expect(result).toHaveValue(text.trim());
  await file.getByText("1 suggested reminder", { exact: true }).click();
  await expect(file.getByRole("link", { name: /Vaihda suodattimet kuuden kuukauden välein.*Review schedule/ })).toBeVisible();
  await expect(useSelection).toHaveCount(0);
  await result.press("ControlOrMeta+a");
  await expect(file.getByText("Select up to 200 characters for the schedule title.")).toBeVisible();
  await expect(useSelection).toHaveCount(0);
  await result.press("ArrowLeft");
  for (let i = 0; i < phrase.length; i++) await result.press("Shift+ArrowRight");
  await useSelection.press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename}`, exact: true });
  const title = draft.getByLabel(/^What needs doing/);
  await expect(title).toHaveValue("Every May or after replacement");
  await expect(draft.getByRole("button", { name: /^Use .* after each completion$/ })).toHaveCount(0);
  await expect(draft.getByRole("spinbutton", { name: /^Every/ })).toBeEmpty();
  await expect(draft.getByRole("radio", { name: /^Start today/ })).not.toBeChecked();
  await draft.getByRole("button", { name: "Calendar and seasonal schedules" }).press("Enter");
  await draft.getByRole("radio", { name: /^Certain months/ }).check();
  await expect(draft.getByRole("group", { name: "Which months?" }).getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(draft.getByRole("button", { name: "Create schedule" })).toBeDisabled();
  await title.fill("Review the replacement interval");
  await expect(title).toHaveValue("Review the replacement interval");
  expect(reads).toBe(1);
});

test("keyboard-selected PDF wording cannot change an unconfirmed schedule while its source is open", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  const filename = `Pending schedule ${info.project.name} ${Date.now()}.pdf`;
  const phrase = "Inspect the fan.";
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([`${phrase}\nClean the filter every 5 weeks.\n${filename}`]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const chooser = file.locator("summary", { hasText: /^Page text$/ });
  await chooser.press("Enter");
  const wording = file.getByRole("textbox", { name: "Text on page 1" });
  await wording.press("ControlOrMeta+a");
  await wording.press("ArrowLeft");
  for (let i = 0; i < phrase.length; i++) await wording.press("Shift+ArrowRight");
  await file.getByRole("link", { name: "Schedule selected text", exact: true }).press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename} · page 1` });
  const title = draft.getByLabel(/^What needs doing/);
  await expect(title).toHaveValue(phrase);
  await draft.getByRole("combobox", { name: /^Where the work applies/ }).click();
  await page.getByRole("option", { name: /^Room A(?:\s|$)/ }).click();
  await draft.getByRole("spinbutton", { name: /^Every/ }).fill("2");
  await draft.getByRole("radio", { name: /^Start today/ }).check();
  const bodies: string[] = [];
  await page.route(url => url.pathname === "/plans/new", async route => {
    const req = route.request();
    const body = req.postData();
    if (!req.headers()["next-action"] || !body?.includes('"sourceFile"')) return route.continue();
    bodies.push(body);
    if (bodies.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await draft.getByRole("button", { name: "Create schedule" }).press("Enter");
  const confirm = draft.getByRole("button", { name: "Confirm original schedule", exact: true });
  await expect(confirm).toBeVisible();
  await draft.getByRole("link", { name: `${filename} · page 1` }).press("Enter");
  const layer = file.locator('.textLayer[data-rendered-page="1"]');
  await selectPdfLines(layer, "Clean the filter every 5 weeks.", "Clean the filter every 5 weeks.");
  await file.getByRole("link", { name: "Schedule selected text", exact: true }).click();
  await expect(title).toHaveValue(phrase);
  await expect(title).toBeDisabled();
  await expect(draft.getByRole("button", { name: /^Use .* after each completion$/ })).toHaveCount(0);
  await expect(draft.getByRole("button", { name: "Replace title with selected text" })).toHaveCount(0);
  await confirm.press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: phrase, exact: true })).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
});

test("start a reminder from a page without selecting text and protect existing edits", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const filename = `Service intervals ${info.project.name} ${Date.now()}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf",
    buffer: syntheticPdf([`Check the fan every month.\nOnly in winter.\n${filename}`,
      "Clean the filter\nevery three weeks.\nEvery year, check the seal."]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  const suggestions = reader.getByText(/suggested reminders?$/);
  await expect(reader.locator('.textLayer[data-rendered-page="1"]')).toBeAttached();
  await expect(suggestions).toHaveCount(0);
  await reader.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(suggestions).toHaveText("2 suggested reminders");
  await suggestions.click();
  await reader.getByRole("link", { name: /Clean the filter every three weeks.*Review schedule/ }).click();
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename} · page 2` });
  const title = draft.getByLabel(/^What needs doing/);
  const interval = draft.getByRole("spinbutton", { name: /^Every/ });
  const unit = draft.getByRole("combobox", { name: /^Unit/ });
  await expect(title).toHaveValue("Clean the filter");
  await expect(interval).toHaveValue("3");
  await expect(unit).toHaveText("weeks");
  await expect(draft.getByRole("radiogroup", { name: "Starting point" }).getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(draft.getByRole("button", { name: "Create schedule" })).toBeDisabled();
  await title.fill("My cleaning routine");
  await interval.fill("4");
  for (const useNew of [false, true]) {
    await draft.getByRole("link", { name: `${filename} · page 2` }).press("Enter");
    await suggestions.press("Enter");
    await reader.getByRole("link", { name: /Every year, check the seal.*Review schedule/ }).press("Enter");
    await expect(title).toHaveValue("My cleaning routine");
    await expect(interval).toHaveValue("4");
    const proposal = draft.getByRole("group", { name: "Suggested reminder" });
    await proposal.getByRole("button", { name: useNew ? "Use task and interval" : "Keep my draft" }).click();
    await expect(title).toHaveValue(useNew ? "Check the seal" : "My cleaning routine");
    await expect(interval).toHaveValue(useNew ? "1" : "4");
    await expect(unit).toHaveText(useNew ? "years" : "weeks");
  }
});

test("choose a month inside a recognized range without assuming a start date", async ({ page }, info) => {
  const dist = process.env.VH_DIST_DIR ?? ".next-e2e";
  const helper = path.resolve(__dirname, "../../dist", dist === ".next-e2e" ? "native-e2e" : "native", "document-ocr");
  test.skip(process.platform !== "darwin" || !existsSync(helper), "Local recognition is unavailable");
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents" });
  const stamp = Date.now();
  const filename = `Synthetic schedule ${info.project.name} ${stamp}.png`;
  const tint = (stamp % 0x1000000).toString(16).padStart(6, "0");
  const buffer = await sharp({ create: { width: 48, height: 24, channels: 3, background: `#${tint}` } }).png().toBuffer();
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({ name: filename, mimeType: "image/png", buffer });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await page.route("**/api/attachments/*/recognized-text", route => route.fulfill({
    json: { text: "Tiiviste vaihdetaan 5–7 kuukauden välein." },
  }));
  await file.getByRole("button", { name: "Read text from photo" }).click();
  await file.getByText("1 suggested reminder", { exact: true }).click();
  await expect(file.getByRole("link", { name: /^Review \d+ months$/ })).toHaveCount(3);
  await file.getByRole("link", { name: "Review 6 months" }).click();
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename}`, exact: true });
  await expect(draft.getByLabel(/^What needs doing/)).toHaveValue("Vaihda tiiviste");
  await expect(draft.getByRole("spinbutton", { name: /^Every/ })).toHaveValue("6");
  await expect(draft.getByRole("combobox", { name: /^Unit/ })).toHaveText("months");
  await expect(draft.getByRole("button", { name: "Create schedule" })).toBeDisabled();
});
