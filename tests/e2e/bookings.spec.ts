import { expect, test, type Page } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

async function openBookingTask(page: Page, {
  defaultProvider = false, equipmentName, providerEmail,
}: { defaultProvider?: boolean; equipmentName?: string; providerEmail?: string } = {}) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/providers/new" });
  const providerName = `Booking provider ${Date.now()}`;
  await page.getByLabel(/^Name/).fill(providerName);
  if (providerEmail) await page.getByLabel("Email", { exact: true }).fill(providerEmail);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("heading", { name: providerName, exact: true })).toBeVisible();

  let equipmentPath: string | undefined;
  if (equipmentName) {
    await page.goto("/equipment/new");
    const add = page.getByRole("dialog", { name: "New equipment", exact: true });
    await add.getByRole("textbox", { name: /^Name/ }).fill(equipmentName);
    await add.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
    await expect(page.getByRole("dialog", { name: "Equipment", exact: true })
      .getByRole("heading", { name: equipmentName, exact: true })).toBeVisible();
    equipmentPath = new URL(page.url()).pathname;
  }
  await page.goto("/plans/new");
  await page.getByLabel(/^What needs doing/).fill(`Booking fixture ${Date.now()}`);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option").filter({ has: page.getByText(equipmentName ?? "Yard lamp", { exact: true }) }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  if (defaultProvider) {
    await page.locator("summary").filter({ hasText: "More plan details" }).press("Enter");
    await page.getByRole("checkbox", { name: "This normally needs a professional", exact: true }).check();
    await page.getByRole("combobox", { name: "Usual provider", exact: true }).click();
    await page.getByRole("option", { name: providerName, exact: true }).click();
  }
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  const planPath = new URL(page.url()).pathname;
  await page.goto("/plans");
  await page.getByRole("main").locator(`a[href="${planPath}"]`).first().click();
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true })
    .locator('a[href^="/tasks/"]:visible').first().click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  return { providerName, equipmentPath, path: new URL(page.url()).pathname };
}

test("the selected booking provider can be contacted without leaving the appointment draft", async ({ page }) => {
  const email = "booking-desk@example.test";
  const { providerName } = await openBookingTask(page, { defaultProvider: true, providerEmail: email });
  const open = page.getByRole("button", { name: "Book a professional", exact: true });
  const book = page.getByRole("dialog", { name: "Book a professional", exact: true });
  await open.press("Enter");
  const emailLink = book.getByRole("link", { name: `Email ${providerName} at ${email}`, exact: true });
  await expect(emailLink).toHaveAttribute("href", `mailto:${email}`);
  await expect(book.getByRole("link", { name: /^Call / })).toHaveCount(0);
  await book.getByRole("radio", { name: "Appointment agreed", exact: true }).check();
  const date = book.getByLabel(/^Appointment date/);
  await date.fill("2030-01-20");

  await book.getByRole("button", { name: "Add provider", exact: true }).press("Enter");
  const add = page.getByRole("dialog", { name: "Add provider", exact: true });
  const name = `Phone-only service ${Date.now()}`;
  const phone = "+1-202-555-0164";
  await add.getByLabel(/^Name/).fill(name);
  await add.getByLabel("Phone", { exact: true }).fill(phone);
  await add.getByRole("button", { name: "Save provider", exact: true }).press("Enter");
  const phoneLink = book.getByRole("link", { name: `Call ${name} at ${phone}`, exact: true });
  await expect(phoneLink).toHaveAttribute("href", `tel:${phone}`);
  await expect(book.getByRole("link", { name: /^Email / })).toHaveCount(0);
  await expect(date).toHaveValue("2030-01-20");
  await book.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await open.press("Enter");
  await expect(phoneLink).toHaveAttribute("href", `tel:${phone}`);
  await expect(date).toHaveValue("2030-01-20");
  await book.getByRole("combobox", { name: /^Provider/ }).press("Enter");
  const search = page.getByRole("searchbox", { name: "Search options", exact: true });
  await search.fill(providerName);
  await search.press("Enter");
  await expect(emailLink).toHaveAttribute("href", `mailto:${email}`);
  await expect(phoneLink).toHaveCount(0);
  await expect(date).toHaveValue("2030-01-20");
});

test("booking edits keep a newer reschedule and recover after a lost response", async ({ page }) => {
  const { providerName, path } = await openBookingTask(page);
  await page.getByRole("button", { name: "Book a professional", exact: true }).click();
  await page.getByRole("combobox", { name: /^Provider/ }).click();
  await page.getByRole("option", { name: providerName, exact: true }).click();
  const book = page.getByRole("dialog", { name: "Book a professional", exact: true });
  const proposed = book.locator("summary").filter({ hasText: "Proposed date and notes" });
  const recordRequest = book.getByRole("button", { name: "Record request", exact: true });
  await proposed.press("Enter");
  await book.getByLabel("Proposed date", { exact: true }).fill("2020-01-20");
  await expect(book.getByRole("checkbox", { name: /^Also move the due date/ })).toBeDisabled();
  await expect(book.getByText("Use today or a later date to move the due date.")).toBeVisible();
  await book.getByLabel("From (optional)", { exact: true }).fill("09:30");
  const end = book.getByLabel("To (optional)", { exact: true });
  await end.fill("08:30");
  await proposed.press("Enter");
  await expect(recordRequest).toBeDisabled();
  await expect(book.getByRole("alert")).toContainText(
    "The end time cannot be before the start time. Open Proposed date and notes to fix it.",
  );
  await proposed.press("Enter");
  await end.fill("");
  await recordRequest.click();
  await expect(book).toBeHidden();
  await expect(page.getByText(/Request sent to.*Proposed date/s)).toContainText("09:30");
  const entry = "Change or cancel the booking";
  await page.getByRole("button", { name: entry, exact: true }).click();
  const stale = page.getByRole("dialog", { name: entry, exact: true });
  const reference = stale.getByLabel("Their booking reference", { exact: true });
  await expect(stale.getByLabel("Date", { exact: true })).toHaveValue("2020-01-20");
  await expect(stale.getByLabel("From", { exact: true })).toHaveValue("09:30");
  await expect(stale.getByLabel("To", { exact: true })).toBeEmpty();
  await reference.fill("Fixture reference");
  await stale.getByLabel("Date", { exact: true }).fill("2030-01-19");
  await reference.press("Escape");
  await expect(stale).toBeHidden();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const trigger = task.getByRole("button", { name: entry, exact: true });
  await expect(trigger).toBeFocused();
  await expect(task.getByText(/Request sent to.*Proposed date/s)).toContainText(formatDate("2020-01-20"));
  const drafts = page.getByText("1 unsaved draft", { exact: true });
  const reopenTask = async () => {
    await expect(drafts).toBeVisible();
    const link = page.getByRole("link", { name: "Task", exact: true });
    if (!await link.isVisible()) await drafts.press("Enter");
    await link.press("Enter");
    await expect(page).toHaveURL(url => url.pathname === path);
  };
  await task.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(task).toBeHidden();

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

  await reopenTask();
  await trigger.press("Enter");
  await expect(reference).toHaveValue("Fixture reference");
  await expect(stale.getByLabel("Date", { exact: true })).toHaveValue("2030-01-19");
  const save = stale.getByRole("button", { name: "Save the booking", exact: true });
  await save.press("Enter");
  await expect(stale.getByRole("alert")).toContainText("This booking changed while you were editing.");
  await expect(reference).toHaveValue("Fixture reference");
  await expect(save).toBeDisabled();
  await stale.getByRole("button", { name: "Load latest booking", exact: true }).press("Enter");
  await expect(reference).toBeEmpty();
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
  await trigger.press("Enter");
  await page.goBack();
  await expect(task).toBeHidden();
  await expect(stale).toBeHidden();
  await reopenTask();
  await expect(reference).toHaveValue("Fixture reference");
  await expect(reference).toBeDisabled();
  await retry.press("Enter");
  await expect(stale).toBeHidden();
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toContain("Fixture reference");
  expect(submissions[1]).toBe(submissions[0]);
  await expect(drafts).toHaveCount(0);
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
  await reference.fill("Discard this change");
  const discard = stale.getByRole("button", { name: "Discard changes", exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await discard.press("Enter");
  await expect(reference).toHaveValue("Discard this change");
  page.once("dialog", dialog => dialog.accept());
  await discard.press("Enter");
  await expect(stale).toBeHidden();
  await expect(drafts).toHaveCount(0);
  await trigger.press("Enter");
  await expect(reference).toHaveValue("Next fixture reference");
});

test("record a request without a date and retry an agreed appointment without duplicating it", async ({ page }) => {
  const { providerName, path } = await openBookingTask(page);
  const open = page.getByRole("button", { name: "Book a professional", exact: true });
  const book = page.getByRole("dialog", { name: "Book a professional", exact: true });
  const provider = book.getByRole("combobox", { name: /^Provider/ });
  const request = book.getByRole("radio", { name: "Request sent", exact: true });
  const agreed = book.getByRole("radio", { name: "Appointment agreed", exact: true });
  const recordRequest = book.getByRole("button", { name: "Record request", exact: true });
  const recordAppointment = book.getByRole("button", { name: "Record appointment", exact: true });
  const change = page.getByRole("button", { name: "Change or cancel the booking", exact: true });
  const complete = page.getByRole("button", { name: "Complete…", exact: true });

  await open.press("Enter");
  await expect(request).toBeChecked();
  await expect(recordRequest).toBeDisabled();
  await expect(book.getByLabel("Proposed date", { exact: true })).toBeHidden();
  await provider.click();
  await page.getByRole("option", { name: providerName, exact: true }).click();
  await request.press("Escape");
  await expect(book).toBeHidden();
  await expect(open).toBeFocused();
  await open.press("Enter");
  await expect(provider).toContainText(providerName);
  await recordRequest.press("Enter");
  await expect(book).toBeHidden();
  await expect(page.getByText(/Request sent to/)).toBeVisible();
  await expect(page.getByText(/waiting for a date/)).toBeVisible();
  await expect(complete).toBeVisible();

  await change.click();
  const update = page.getByRole("dialog", { name: "Change or cancel the booking", exact: true });
  await update.getByRole("combobox", { name: /^Where this booking stands/ }).click();
  await page.getByRole("option", { name: /^Cancelled/ }).click();
  await update.getByRole("button", { name: "Cancel the booking", exact: true }).click();
  await expect(open).toBeVisible();

  await open.press("Enter");
  await provider.click();
  await page.getByRole("option", { name: providerName, exact: true }).click();
  await request.press("ArrowDown");
  await expect(agreed).toBeChecked();
  await expect(recordAppointment).toBeDisabled();
  await agreed.press("Escape");
  await expect(book).toBeHidden();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Close", exact: true }).click();
  await expect(task).toBeHidden();
  const drafts = page.getByText("1 unsaved draft", { exact: true });
  await drafts.click();
  await page.getByRole("link", { name: "Task", exact: true }).click();
  await expect(book).toBeHidden();
  await open.press("Enter");
  await expect(agreed).toBeChecked();
  await expect(recordAppointment).toBeDisabled();
  const date = book.getByLabel(/^Appointment date/);
  await date.fill("2030-01-20");
  await book.locator("summary").filter({ hasText: "More appointment details" }).press("Enter");
  const reference = book.getByLabel("Their booking reference", { exact: true });
  await reference.fill("Appointment fixture reference");
  await expect(book.getByRole("checkbox", { name: /^Also move the due date/ })).not.toBeChecked();

  const submissions: string[] = [];
  await page.route(url => url.pathname === path, async (route) => {
    const post = route.request();
    if (post.method() !== "POST" || !post.headers()["next-action"]) return route.continue();
    submissions.push(post.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await route.abort();
  });
  await recordAppointment.press("Enter");
  await expect(book.getByRole("alert")).toContainText("retry to confirm");
  await expect(date).toBeDisabled();
  await book.getByRole("button", { name: "Close for now", exact: true }).press("Enter");
  await expect(book).toBeHidden();
  await open.press("Enter");
  await expect(agreed).toBeChecked();
  await expect(date).toHaveValue("2030-01-20");
  await expect(reference).toHaveValue("Appointment fixture reference");
  await book.getByRole("button", { name: "Confirm saved booking", exact: true }).press("Enter");
  await expect(book).toBeHidden();
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toContain('"status":"confirmed"');
  expect(submissions[1]).toBe(submissions[0]);
  await expect(page.getByText(/Appointment agreed with/)).toBeVisible();
  await expect(page.getByText("Booking recorded", { exact: true })).toHaveCount(2);
  await expect(page.getByText("Booking cancelled", { exact: true })).toBeVisible();
  await expect(complete).toBeVisible();
});

test("a request using only defaults survives Back and record eviction after a lost response", async ({ page }) => {
  const { providerName, path } = await openBookingTask(page, { defaultProvider: true });
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const book = page.getByRole("dialog", { name: "Book a professional", exact: true });
  const open = task.getByRole("button", { name: "Book a professional", exact: true });
  const drafts = page.getByText("1 unsaved draft", { exact: true });
  const link = page.getByRole("link", { name: "Task", exact: true });
  const reopenTask = async () => {
    if (!await link.isVisible()) await drafts.click();
    await link.click();
    await expect(page).toHaveURL(url => url.pathname === path);
  };

  const submissions: string[] = [];
  await page.route(url => url.pathname === path, async route => {
    const post = route.request();
    if (post.method() !== "POST" || !post.headers()["next-action"]) return route.continue();
    submissions.push(post.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await route.abort();
  });

  await open.press("Enter");
  await expect(book.getByRole("combobox", { name: /^Provider/ })).toHaveText(providerName);
  const request = book.getByRole("radio", { name: "Request sent", exact: true });
  const agreed = book.getByRole("radio", { name: "Appointment agreed", exact: true });
  await request.press("ArrowDown");
  await expect(agreed).toBeChecked();
  page.once("dialog", dialog => dialog.accept());
  await book.getByRole("button", { name: "Discard draft", exact: true }).press("Enter");
  await expect(book).toBeHidden();
  await expect(drafts).toHaveCount(0);

  await open.press("Enter");
  await expect(request).toBeChecked();
  await book.getByRole("button", { name: "Record request", exact: true }).press("Enter");
  await expect(book.getByRole("alert")).toContainText("retry to confirm");
  await book.getByRole("button", { name: "Close for now", exact: true }).press("Enter");
  await expect(book).toBeHidden();
  await task.getByRole("button", { name: "Close", exact: true }).click();
  await expect(task).toBeHidden();
  await expect(drafts).toBeVisible();

  await reopenTask();
  await open.press("Enter");
  await page.goBack();
  await expect(task).toBeHidden();
  await expect(book).toBeHidden();
  await expect(drafts).toBeVisible();

  const main = page.getByRole("main");
  await main.getByRole("link", { name: "New plan", exact: true }).click();
  const newPlan = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  await newPlan.getByRole("button", { name: "Close", exact: true }).click();
  await expect(newPlan).toBeHidden();
  await page.getByRole("navigation", { name: "Sections", exact: true }).locator('a[href="/equipment"]').click();
  await expect(page).toHaveURL(/\/equipment$/);
  const equipment = await main.locator('a[href^="/equipment/"]').evaluateAll(links =>
    [...new Set(links.map(link => link.getAttribute("href") ?? "").filter(href => /^\/equipment\/[0-9a-f-]{36}$/.test(href)))],
  );
  expect(equipment.length).toBeGreaterThanOrEqual(4);
  for (const href of [...equipment.slice(0, 4), "/equipment/new"]) {
    await main.locator(`a[href="${href}"]`).first().click();
    const record = page.getByRole("dialog", { name: href.endsWith("/new") ? "New equipment" : "Equipment", exact: true });
    await record.getByRole("button", { name: "Close", exact: true }).click();
    await expect(record).toBeHidden();
  }

  await expect(drafts).toBeVisible();
  await reopenTask();
  const retry = book.getByRole("button", { name: "Confirm saved booking", exact: true });
  await expect(retry).toBeVisible();
  await retry.press("Enter");
  await expect(book).toBeHidden();
  await expect(page.getByText(/Request sent to/)).toBeVisible();
  await expect(page.getByText("Booking recorded", { exact: true })).toHaveCount(1);
  await expect(drafts).toHaveCount(0);
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toContain('"idempotencyKey":');
  expect(submissions[1]).toBe(submissions[0]);
});

test("Waiting distinguishes a proposal from an agreed visit and opens its task for recording work", async ({ page }) => {
  const { providerName, equipmentPath, path } = await openBookingTask(page, { equipmentName: `Service fixture ${Date.now()}` });
  if (!equipmentPath) throw new Error("Missing fixture equipment");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const title = await task.getByRole("heading", { level: 1 }).innerText();
  const checkEquipment = async (visit: string) => {
    await page.goto(equipmentPath);
    const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
    for (const tab of ["Overview", "Maintenance"]) {
      await equipment.getByRole("tab", { name: tab, exact: true }).press("Enter");
      const row = equipment.getByRole("tabpanel", { name: tab }).getByRole("listitem")
        .filter({ has: page.getByRole("link", { name: title, exact: true }) });
      const work = row.getByRole("link", { name: title, exact: true });
      await expect(work).toHaveAttribute("href", path);
      const deadline = `Due ${formatDate("2026-09-13")}`;
      await expect(row.getByText(deadline, { exact: true })).toBeVisible();
      await expect(row.getByText(visit, { exact: true })).toBeVisible();
      await expect(work).toHaveAccessibleDescription(`${deadline}${tab === "Maintenance" ? " Waiting" : ""} ${visit}`);
    }
  };
  const proposedDate = "2020-01-20";
  const agreedDate = "2020-01-22";
  await task.getByRole("button", { name: "Book a professional", exact: true }).press("Enter");
  const book = page.getByRole("dialog", { name: "Book a professional", exact: true });
  await book.getByRole("combobox", { name: /^Provider/ }).click();
  await page.getByRole("option", { name: providerName, exact: true }).click();
  await book.locator("summary").filter({ hasText: "Proposed date and notes" }).press("Enter");
  await book.getByLabel("Proposed date", { exact: true }).fill(proposedDate);
  await book.getByRole("button", { name: "Record request", exact: true }).press("Enter");
  await expect(task.getByText(/Request sent to/)).toBeVisible();
  const proposal = `Request sent to ${providerName} · Proposed date ${formatDate(proposedDate)} · Work still open`;
  await checkEquipment(proposal);

  await page.goto("/today");
  const queue = page.getByRole("navigation", { name: "Work status", exact: true });
  await queue.getByRole("link", { name: /^Waiting\b/ }).press("Enter");
  await expect(page).toHaveURL("/today?queue=waiting&scope=all");
  const main = page.getByRole("main");
  const row = main.getByRole("listitem").filter({ has: page.getByRole("link", { name: title, exact: true }) });
  const link = row.getByRole("link", { name: title, exact: true });
  await expect(link).toHaveAttribute("href", path);
  await expect(row).toContainText(proposal);
  await link.press("Enter");
  await expect(task).toBeVisible();
  await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toHaveCount(0);

  const updateName = "Change or cancel the booking";
  await task.getByRole("button", { name: updateName, exact: true }).press("Enter");
  const update = page.getByRole("dialog", { name: updateName, exact: true });
  await update.getByRole("combobox", { name: /^Where this booking stands/ }).click();
  await page.getByRole("option", { name: /^Confirmed\b/ }).click();
  await update.getByLabel("Date", { exact: true }).fill(agreedDate);
  await update.getByRole("button", { name: "Save the booking", exact: true }).press("Enter");
  await expect(update).toBeHidden();
  await task.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL("/today?queue=waiting&scope=all");
  const confirmed = `Appointment agreed with ${providerName} · ${formatDate(agreedDate)} · Work still open`;
  await expect(row).toContainText(confirmed);
  await checkEquipment(confirmed);
  await page.goto("/today?queue=waiting&scope=all");

  await link.press("Enter");
  await task.getByRole("button", { name: "Complete…", exact: true }).press("Enter");
  const work = page.getByRole("dialog", { name: "Record work", exact: true });
  await work.getByRole("button", { name: "Change details or add notes", exact: true }).press("Enter");
  await work.getByRole("combobox", { name: /^Who did it/ }).click();
  await page.getByRole("option", { name: new RegExp(`^${providerName}`) }).click();
  await work.getByRole("combobox", { name: "How did it go", exact: true }).click();
  await page.getByRole("option", { name: "Done, but something needs watching", exact: true }).click();
  await work.getByRole("button", { name: "Record completion", exact: true }).press("Enter");
  const receipt = task.locator("section").filter({ has: page.getByRole("heading", { name: "Recorded work", exact: true }) });
  await expect(receipt.getByText("Done, with something to watch", { exact: true })).toBeVisible();
  await expect(receipt.getByText(`${providerName} · logged by Lucas`, { exact: true })).toBeVisible();
  await task.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL("/today?queue=waiting&scope=all");
  await expect(row).toHaveCount(0);
});

test("Today shows the time of a confirmed visit even when its task is due much later", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "lucas", { next: "/providers/new" });
  const providerName = `Visit desk ${info.project.name} ${Date.now()}`;
  await page.getByLabel(/^Name/).fill(providerName);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("heading", { name: providerName, exact: true })).toBeVisible();

  const today = localDateOf(Date.now(), "Europe/Helsinki");
  const title = `Arrange filter service ${info.project.name} ${Date.now()}`;
  await page.goto("/tasks/new");
  const create = page.getByRole("dialog", { name: "Add work", exact: true });
  await create.getByLabel(/^What needs doing/).fill(title);
  await create.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await create.getByLabel(/^Due date/).fill(addDaysLocal(today, 45));
  await create.getByRole("button", { name: "Create task", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Book a professional", exact: true }).click();
  const book = page.getByRole("dialog", { name: "Book a professional", exact: true });
  await book.getByRole("combobox", { name: /^Provider/ }).click();
  await page.getByRole("option", { name: providerName, exact: true }).click();
  await book.locator("summary").filter({ hasText: "Proposed date and notes" }).click();
  await book.getByLabel("Proposed date", { exact: true }).fill(today);
  await book.getByLabel("From (optional)", { exact: true }).fill("10:00");
  await book.getByLabel("To (optional)", { exact: true }).fill("11:00");
  await book.getByRole("button", { name: "Record request", exact: true }).click();
  await expect(book).toBeHidden();

  const link = page.getByRole("link", { name: title, exact: true });
  await page.goto("/today");
  await expect(link).toHaveCount(0);
  await page.goto(path);
  const editLabel = "Change or cancel the booking";
  await task.getByRole("button", { name: editLabel }).click();
  const edit = page.getByRole("dialog", { name: editLabel });
  await edit.getByRole("combobox", { name: /^Where this booking stands/ }).click();
  await page.getByRole("option", { name: /^Confirmed/ }).click();
  await edit.getByRole("button", { name: "Save the booking", exact: true }).click();
  await expect(edit).toBeHidden();

  await page.goto("/today");
  await expect(link).toHaveCount(1);
  const row = page.getByRole("listitem").filter({ has: link });
  await expect(page.getByRole("heading", { name: "Scheduled visits", exact: true })).toBeVisible();
  await expect(row).toContainText(providerName);
  await expect(row).toContainText("10:00");
  await expect(row).toContainText("11:00");
  await expect(link).toHaveAttribute("href", path);
  await link.click();
  await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
});
