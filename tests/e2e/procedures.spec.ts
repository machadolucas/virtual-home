import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { login, nextClientIp, openContext } from "./fixtures";

test("procedure edits save new versions while earlier instructions remain read-only", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/procedures" });
  await page.getByRole("button", { name: "New procedure", exact: true }).click();
  await page.getByRole("dialog").getByLabel(/^Title/).fill("E2E filter service");
  await page.getByRole("button", { name: "Create procedure", exact: true }).click();

  await page.getByRole("button", { name: "Add a step", exact: true }).click();
  const stepTitle = page.getByRole("textbox", { name: "Step 1 title", exact: true });
  await stepTitle.fill("Turn the unit off");
  await page.getByRole("button", { name: "Save procedure", exact: true }).click();
  await expect(page.getByText("Version history (1)", { exact: true })).toBeVisible();

  await stepTitle.fill("Turn the unit off at the isolator");
  await page.getByRole("button", { name: "Save procedure", exact: true }).click();
  await expect(page.getByText("Version history (2)", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "E2E filter service", exact: true })).toBeVisible();

  const history = page.getByText("Version history (2)", { exact: true });
  await history.click();
  await page.getByRole("link", { name: "v1", exact: true }).click();
  await expect(page).toHaveURL(/\?version=/);
  await expect(page.getByText(/^1\s*Turn the unit off$/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Save procedure", exact: true })).toHaveCount(0);

  await page.getByRole("link", { name: "Edit current procedure", exact: true }).click();
  await expect(page).toHaveURL(/\/procedures\/[0-9a-f-]+$/);
  await expect(page.getByRole("textbox", { name: "Step 1 title", exact: true })).toHaveValue(
    "Turn the unit off at the isolator",
  );
});

async function openCompletionDetails(dialog: Locator) {
  const change = dialog.getByRole("button", { name: "Change details or add notes", exact: true });
  if (await change.getAttribute("aria-expanded") === "false") await change.click();
}

async function openGaugeTask(page: Page, title: string) {
  await login(page, "lucas", { next: "/procedures" });
  await page.getByRole("button", { name: "New procedure", exact: true }).click();
  await page.getByRole("dialog").getByLabel(/^Title/).fill(title);
  await page.getByRole("button", { name: "Create procedure", exact: true }).click();
  await page.getByRole("button", { name: "Add a step", exact: true }).click();
  await page.getByRole("textbox", { name: "Step 1 title", exact: true }).fill("Check the gauge");
  await page.getByRole("button", { name: "Add a check", exact: true }).first().click();
  await page.getByRole("textbox", { name: "Checks for step 1 item 1", exact: true }).fill("Gauge");
  await page.getByRole("combobox", { name: "Value required for Checks for step 1 item 1", exact: true }).click();
  await page.getByRole("option", { name: "A number", exact: true }).click();
  await page.getByRole("button", { name: "Add a step", exact: true }).click();
  await page.getByRole("textbox", { name: "Step 2 title", exact: true }).fill("Check the cover");
  await page.getByRole("button", { name: "Save procedure", exact: true }).click();
  await expect(page.getByText("Version history (1)", { exact: true })).toBeVisible();

  await page.goto("/plans/new");
  await page.getByLabel(/^What needs doing/).fill(title);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.getByRole("combobox", { name: "Instructions", exact: true }).click();
  await page.getByRole("option", { name: `${title} v1`, exact: true }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true })
    .locator('a[href^="/tasks/"]:visible').first().click();
  await expect(page.getByRole("dialog", { name: "Task", exact: true })).toBeVisible();
  return new URL(page.url()).pathname;
}

test("a stale checklist tick keeps the household reading and a correction keeps the latest check state", async ({ page, browser }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const taskUrl = await openGaugeTask(page, `Reading fixture ${info.project.name} ${Date.now()}`);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const reading = task.getByRole("spinbutton", { name: "Gauge value", exact: true });
  const check = task.getByRole("checkbox", { name: "Gauge", exact: true });
  const save = task.getByRole("button", { name: "Save reading for Gauge", exact: true });
  const context = await openContext(browser);
  try {
    const other = await context.newPage();
    await login(other, "marja", { next: taskUrl });
    const peerTask = other.getByRole("dialog", { name: "Task", exact: true });
    const peerReading = peerTask.getByRole("spinbutton", { name: "Gauge value", exact: true });
    const peerCheck = peerTask.getByRole("checkbox", { name: "Gauge", exact: true });
    await peerReading.fill("42");
    await peerCheck.press("Space");
    await expect(peerCheck).toBeChecked();
    await expect(reading).toHaveValue("");
    await expect(save).toBeDisabled();

    // Checking a stale tablet's untouched box still returns the other member's stored number.
    await check.press("Space");
    await expect(check).toBeChecked();
    await expect(reading).toHaveValue("42");

    await reading.fill("");
    await reading.press("-");
    expect(await reading.evaluate(input => (input as HTMLInputElement).validity.badInput)).toBe(true);
    await save.press("Enter");
    await expect(reading).toBeFocused();
    await other.reload();
    await expect(peerReading).toHaveValue("42");

    // A peer changes the check while the first tablet prepares a correction.
    await reading.fill("41.5");
    await peerCheck.press("Space");
    await expect(peerCheck).not.toBeChecked();
    await save.press("Enter");
    await expect(save).toBeDisabled();
    await expect(save).toBeFocused();
    await expect(check).not.toBeChecked();
    await other.reload();
    await expect(peerReading).toHaveValue("41.5");
    await expect(peerCheck).not.toBeChecked();
  } finally {
    await context.close();
  }
});

test("task action failures preserve the procedure reading, completion draft and keyboard focus", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.addInitScript(() => {
    const activityStreams = new Set<EventSource>();
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(url, location.href).searchParams.get("view") === "activity") activityStreams.add(this);
      }

      close() {
        activityStreams.delete(this);
        super.close();
      }
    };
    document.addEventListener("vh-test-occurrence-changed", () => {
      for (const stream of activityStreams) {
        stream.dispatchEvent(new MessageEvent("activity", { data: JSON.stringify({ topic: "occurrence.changed" }) }));
      }
    });
  });
  await openGaugeTask(page, `E2E procedure retry ${Date.now()}`);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const firstStep = task.getByRole("button", { name: /^Check the gauge/ });
  const secondStep = task.getByRole("button", { name: /^Check the cover/ });
  const reading = task.getByRole("spinbutton", { name: "Gauge value", exact: true });
  const done = task.getByRole("button", { name: "Step done", exact: true });
  await expect(task).toBeVisible();
  const taskUrl = new URL(page.url()).pathname;
  const isAction = (request: Request) =>
    request.method() === "POST" && Boolean(request.headers()["next-action"]);

  await reading.fill("42");
  const failingStep = Promise.withResolvers<void>();
  await page.route(taskUrl, async route => {
    await failingStep.promise;
    await route.abort();
  }, { times: 1 });
  try {
    await done.press("Enter");
    await expect(done).toHaveAttribute("aria-busy", "true");
    await expect(done).toBeFocused();
  } finally {
    failingStep.resolve();
  }
  await expect(page.getByText(/The connection was interrupted/)).toBeVisible();
  await expect(firstStep).toHaveAttribute("aria-expanded", "true");
  await expect(secondStep).toHaveAttribute("aria-expanded", "false");
  await expect(reading).toHaveValue("42");
  await expect(done).toBeFocused();

  await done.press("Enter");
  await expect(secondStep).toHaveAttribute("aria-expanded", "true");
  await expect(secondStep).toBeFocused();
  await expect(page.getByText(/The connection was interrupted/)).toHaveCount(0);
  await page.evaluate(async () => {
    document.dispatchEvent(new Event("vh-test-occurrence-changed"));
    // Let the editor guard's refresh debounce expire.
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await expect(secondStep).toBeFocused();
  await firstStep.click();
  await expect(reading).toHaveValue("42");

  const complete = task.getByRole("button", { name: "Complete…", exact: true });
  const dialog = page.getByRole("dialog", { name: "Record work" });
  const notes = dialog.getByRole("textbox", { name: "Notes", exact: true });
  const submit = dialog.getByRole("button", { name: "Record completion", exact: true });
  await complete.click();
  await openCompletionDetails(dialog);
  await notes.fill("Checked the gauge");
  const pause = Promise.withResolvers<void>();
  await page.route(taskUrl, async (route) => {
    await pause.promise;
    await route.abort();
  }, { times: 1 });
  const firstRequest = page.waitForRequest(isAction);
  try {
    await submit.click();
    await firstRequest;
    await expect(submit).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(notes).toHaveValue("Checked the gauge");
  } finally {
    pause.resolve();
  }
  await expect(dialog.getByRole("alert")).toContainText("The connection was interrupted");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(complete).toBeFocused();
  await complete.press("Enter");
  await expect(notes).toHaveValue("Checked the gauge");

  await page.route(taskUrl, (route) => route.abort(), { times: 1 });
  const retryRequest = page.waitForRequest(isAction);
  await submit.click();
  const originalKey = (await firstRequest).postData()?.match(/"requestId":"([^"]+)"/)?.[1];
  const retryKey = (await retryRequest).postData()?.match(/"requestId":"([^"]+)"/)?.[1];
  expect(originalKey).toBeTruthy();
  expect(retryKey).toBe(originalKey);
  await expect(dialog.getByRole("alert")).toContainText("The connection was interrupted");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(complete).toBeFocused();
  await complete.press("Enter");
  await openCompletionDetails(dialog);
  await expect(notes).toBeEmpty();
});

test("a completion-only draft survives record eviction and keeps its retry ID", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans/new" });
  await page.getByLabel(/^What needs doing/).fill(`Completion draft fixture ${Date.now()}`);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  const planPath = new URL(page.url()).pathname;
  await page.goto("/plans");

  const main = page.getByRole("main");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const complete = task.getByRole("button", { name: "Complete…", exact: true });
  const dialog = page.getByRole("dialog", { name: "Record work" });
  const outcome = dialog.getByRole("combobox", { name: "How did it go", exact: true });
  const notes = dialog.getByRole("textbox", { name: "Notes", exact: true });
  const submit = dialog.getByRole("button", { name: "Record completion", exact: true });
  const draft = page.getByText("1 unsaved draft", { exact: true });
  const changeOutcome = async (label: string) => {
    await openCompletionDetails(dialog);
    await outcome.click();
    await page.getByRole("option", { name: label, exact: true }).click();
  };
  const openTask = async () => {
    await main.locator(`a[href="${planPath}"]`).first().click();
    await page.getByRole("dialog", { name: "Maintenance plan", exact: true })
      .locator('a[href^="/tasks/"]:visible').first().click();
    await expect(task).toBeVisible();
  };
  const parkTask = async () => {
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
    await task.getByRole("button", { name: "Close", exact: true }).click();
    await expect(task).toBeHidden();
  };
  const reopenDraft = async () => {
    const link = page.getByRole("link", { name: "Task", exact: true });
    if (!await link.isVisible()) await draft.click();
    await link.click();
    await complete.click();
  };

  await openTask();
  await complete.click();
  await changeOutcome("Done");
  await parkTask();
  await expect(draft).toHaveCount(0);

  await openTask();
  const taskPath = new URL(page.url()).pathname;
  await complete.click();
  await changeOutcome("Partly done");
  await parkTask();
  await expect(draft).toBeVisible();
  await reopenDraft();
  await expect(outcome).toHaveText("Partly done");
  await expect(notes).toBeEmpty();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(draft).toHaveCount(0);

  await complete.click();
  await openCompletionDetails(dialog);
  await notes.fill("Only the completion note was edited.");
  await parkTask();
  await expect(draft).toBeVisible();
  await reopenDraft();
  await expect(notes).toHaveValue("Only the completion note was edited.");
  await expect(outcome).toHaveText("Done");
  const isAction = (request: Request) =>
    request.method() === "POST" && Boolean(request.headers()["next-action"]);
  await page.route(taskPath, (route) => isAction(route.request()) ? route.abort() : route.continue());
  const submitAndReadKey = async () => {
    const request = page.waitForRequest(isAction);
    await submit.click();
    const key = (await request).postData()?.match(/"requestId":"([^"]+)"/)?.[1];
    expect(key).toBeTruthy();
    await expect(dialog.getByRole("alert")).toContainText("The connection was interrupted");
    return key;
  };
  const originalKey = await submitAndReadKey();
  await parkTask();

  const section = async (href: string, inMore = false) => {
    if (isMobile && inMore) {
      await page.getByRole("button", { name: "More sections", exact: true }).click();
      await page.getByRole("dialog", { name: "All sections", exact: true }).locator(`a[href="${href}"]`).click();
    } else {
      await page.getByRole("navigation", { name: "Sections", exact: true }).locator(`a[href="${href}"]`).click();
    }
    await expect(page).toHaveURL(new RegExp(`${href}$`));
  };
  const visit = async (href: string, title: string) => {
    await main.locator(`a[href="${href}"]`).first().click();
    const record = page.getByRole("dialog", { name: title, exact: true });
    await record.getByRole("button", { name: "Close", exact: true }).click();
    await expect(record).toBeHidden();
  };
  await section("/equipment");
  const equipmentHrefs = await main.locator('a[href^="/equipment/"]').evaluateAll((links) =>
    links.flatMap((link) => {
      const href = link.getAttribute("href");
      return href && /^\/equipment\/[0-9a-f-]{36}$/.test(href) ? [href] : [];
    }),
  );
  const uniqueEquipment = [...new Set(equipmentHrefs)];
  expect(uniqueEquipment.length).toBeGreaterThanOrEqual(4);
  for (const href of uniqueEquipment.slice(0, 4)) await visit(href, "Equipment");
  await visit("/equipment/new", "New equipment");
  await section("/supplies", true);
  await visit("/supplies/new", "New supply");
  await section("/projects", true);
  await visit("/projects/new", "New project");

  await expect(page.locator(`[data-record-scope="${taskPath}"]`)).toHaveCount(1);
  await expect(page.getByRole("alert").filter({ hasText: "The connection was interrupted." })).toHaveCount(0);
  await reopenDraft();
  await expect(dialog.getByRole("alert")).toContainText("The connection was interrupted.");
  await expect(notes).toHaveValue("Only the completion note was edited.");
  expect(await submitAndReadKey()).toBe(originalKey);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(draft).toHaveCount(0);
});
