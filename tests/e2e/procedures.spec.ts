import { expect, test, type Request } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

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
  await login(page, "lucas", { next: "/procedures" });
  const title = `E2E procedure retry ${Date.now()}`;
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
  await page.route(taskUrl, (route) => route.abort(), { times: 1 });
  await done.press("Enter");
  await expect(page.getByText(/The connection was interrupted/)).toBeVisible();
  await expect(firstStep).toHaveAttribute("aria-expanded", "true");
  await expect(secondStep).toHaveAttribute("aria-expanded", "false");
  await expect(reading).toHaveValue("42");
  await expect(done).toBeFocused();

  await done.press("Enter");
  await expect(secondStep).toHaveAttribute("aria-expanded", "true");
  await expect(secondStep).toBeFocused();
  await page.evaluate(async () => {
    document.dispatchEvent(new Event("vh-test-occurrence-changed"));
    // Let the editor guard's refresh debounce expire.
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  await expect(secondStep).toBeFocused();
  await firstStep.click();
  await expect(reading).toHaveValue("42");

  const complete = task.getByRole("button", { name: "Complete…", exact: true });
  const dialog = page.getByRole("dialog", { name: "Record this as done" });
  const notes = dialog.getByRole("textbox", { name: "Notes", exact: true });
  const submit = dialog.getByRole("button", { name: "Record completion", exact: true });
  await complete.click();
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
  await expect(notes).toBeEmpty();
});
