import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("booking edits keep a newer reschedule and recover after a lost response", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/providers/new" });
  const providerName = `Booking provider ${Date.now()}`;
  await page.getByLabel(/^Name/).fill(providerName);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("heading", { name: providerName, exact: true })).toBeVisible();

  await page.goto("/plans/new");
  await page.getByLabel(/^What needs doing/).fill(`Booking fixture ${Date.now()}`);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true }).locator('a[href^="/tasks/"]').first().click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;
  await page.getByRole("button", { name: "Book a professional", exact: true }).click();
  await page.getByRole("combobox", { name: /^Provider/ }).click();
  await page.getByRole("option", { name: providerName, exact: true }).click();
  const book = page.getByRole("dialog").last();
  await book.getByLabel("Date", { exact: true }).fill("2030-01-20");
  await book.getByLabel("From", { exact: true }).fill("09:30");
  await book.getByRole("button", { name: "Record the booking", exact: true }).click();
  const entry = "Change or cancel the booking";
  await page.getByRole("button", { name: entry, exact: true }).click();
  const stale = page.getByRole("dialog", { name: entry, exact: true });
  const reference = stale.getByLabel("Their booking reference", { exact: true });
  await expect(stale.getByLabel("Date", { exact: true })).toHaveValue("2030-01-20");
  await reference.fill("Fixture reference");

  const second = await page.context().newPage();
  try {
    await second.goto(path);
    await second.getByRole("button", { name: entry, exact: true }).click();
    const updated = second.getByRole("dialog", { name: entry, exact: true });
    await updated.getByRole("combobox", { name: /^Where this booking stands/ }).click();
    await second.getByRole("option", { name: /^Rescheduled/ }).click();
    await updated.getByLabel("Date", { exact: true }).fill("2030-01-21");
    await updated.getByLabel("From", { exact: true }).fill("10:00");
    await updated.getByRole("button", { name: "Save the booking", exact: true }).click();
    await expect(updated).toBeHidden();
  } finally { await second.close(); }

  const save = stale.getByRole("button", { name: "Save the booking", exact: true });
  await save.press("Enter");
  await expect(stale.getByRole("alert")).toContainText("This booking changed while you were editing.");
  await expect(reference).toHaveValue("Fixture reference");
  await expect(save).toBeDisabled();
  await stale.getByRole("button", { name: "Load latest booking", exact: true }).press("Enter");
  await expect(stale.getByLabel("Date", { exact: true })).toHaveValue("2030-01-21");
  await expect(stale.getByLabel("From", { exact: true })).toHaveValue("10:00");

  const submissions: string[] = [];
  await page.route(url => url.pathname === path, async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    submissions.push(request.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await route.abort();
  });
  await reference.fill("Fixture reference");
  await save.click();
  const retry = stale.getByRole("button", { name: "Retry booking update", exact: true });
  await expect(stale.getByRole("alert")).toContainText("retry to confirm");
  await expect(reference).toHaveValue("Fixture reference");
  await expect(reference).toBeDisabled();
  await stale.getByRole("button", { name: "Close for now", exact: true }).press("Enter");
  await expect(stale).toBeHidden();
  await page.getByRole("button", { name: entry, exact: true }).press("Enter");
  await expect(reference).toHaveValue("Fixture reference");
  await expect(reference).toBeDisabled();
  await retry.press("Enter");
  await expect(stale).toBeHidden();
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toContain("Fixture reference");
  expect(submissions[1]).toBe(submissions[0]);
  await expect(page.getByText(/ref Fixture reference/)).toBeVisible();

  await page.getByRole("button", { name: entry, exact: true }).press("Enter");
  await expect(reference).toBeEnabled();
  await reference.fill("Next fixture reference");
  await save.press("Enter");
  await expect(stale).toBeHidden();
  expect(submissions).toHaveLength(3);
  expect(submissions[2]).toContain("Next fixture reference");
  const extractKey = (body: string | undefined) => body?.match(/"idempotencyKey":"([^"]+)"/)?.[1];
  expect(extractKey(submissions[0])).toBeTruthy();
  expect(extractKey(submissions[2])).toBeTruthy();
  expect(extractKey(submissions[2])).not.toBe(extractKey(submissions[0]));
  await page.reload();
  await page.getByRole("button", { name: entry, exact: true }).click();
  await expect(stale.getByLabel("Date", { exact: true })).toHaveValue("2030-01-21");
  await expect(reference).toHaveValue("Next fixture reference");
});
