import { expect, test, type Locator, type Page } from "@playwright/test";
import { localDateOf } from "@/domain/time";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function addProvider(page: Page, name: string, email: string) {
  const form = page.getByRole("dialog", { name: "Add provider", exact: true });
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.getByRole("textbox", { name: "Email", exact: true }).fill(email);
  await form.getByRole("button", { name: "Save provider" }).press("Enter");
  await expect(page.getByRole("dialog", { name: "Provider", exact: true }).getByRole("heading", { name, exact: true })).toBeVisible();
  return new URL(page.url()).pathname;
}

async function clickPhoneTarget(control: Locator) {
  await expect(control).toBeVisible();
  const bounds = await control.boundingBox();
  expect(bounds?.width).toBeGreaterThanOrEqual(44);
  expect(bounds?.height).toBeGreaterThanOrEqual(44);
  await control.click({ position: { x: 4, y: 5 } });
}

async function bookVisit(page: Page, task: Locator, provider: string) {
  await task.getByRole("button", { name: "Book a professional", exact: true }).press("Enter");
  const booking = page.getByRole("dialog", { name: "Book a professional", exact: true });
  await booking.getByRole("combobox", { name: /^Provider/ }).click();
  await page.getByRole("option", { name: provider, exact: true }).click();
  await booking.getByRole("radio", { name: /^Appointment agreed/ }).check();
  await booking.getByLabel(/^Appointment date/).fill(localDateOf(Date.now(), "Europe/Helsinki"));
  await booking.getByRole("button", { name: "Record appointment", exact: true }).press("Enter");
  await expect(task.getByText(/Appointment agreed with/)).toBeVisible();
}

test("choose the booked provider directly and confirm the work separately", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/providers/new" });
  const stamp = `${info.project.name}-${Date.now()}`;
  const provider = `Visit technician ${stamp}`;
  await addProvider(page, provider, "visit@example.test");
  await page.goto("/tasks/new");
  const create = page.getByRole("dialog", { name: "Add work", exact: true });
  const title = `Inspect fixture ${stamp}`;
  await create.getByLabel(/^What needs doing/).fill(title);
  await create.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await create.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await bookVisit(page, task, provider);
  const open = task.getByRole("button", { name: "Complete…", exact: true });
  await open.press("Enter");
  const record = page.getByRole("dialog", { name: "Record work", exact: true });
  await expect(record).toContainText("Lucas (you)");
  await expect(record).toContainText(`Booked with ${provider}`);
  const writes: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.headers()["next-action"]) writes.push(r.url());
  });
  await clickPhoneTarget(record.getByRole("button", { name: "They did the work" }));
  await expect(record).toContainText(`Work done by ${provider}`);
  await record.getByRole("button", { name: "Undo choice" }).press("Escape");
  await expect(record).toBeHidden();
  await open.press("Enter");
  await expect(record).toContainText(`Work done by ${provider}`);
  await expect(record.getByRole("combobox", { name: /^Who did it/ })).toHaveCount(0);
  expect(writes).toHaveLength(0);
  await record.getByRole("button", { name: "Record completion", exact: true }).press("Enter");
  await expect(task.getByRole("region", { name: "Work receipt" })).toContainText(provider);
  expect(writes).toHaveLength(1);
});

test("contact the booked provider or actual performer from their equipment and return to the same work", async ({ page }, info) => {
  test.slow();
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const stamp = `${info.project.name}-${Date.now()}`;
  const name = `Fixture pump ${stamp}`, title = `Inspect pump ${stamp}`;
  const desk = `Pump service desk ${stamp}`, performer = `Pump technician ${stamp}`;
  const deskEmail = "desk@example.test", performerEmail = "technician@example.test";
  await login(page, "lucas", { next: "/providers/new" });
  const deskPath = await addProvider(page, desk, deskEmail);
  await page.goto("/providers/new");
  const performerPath = await addProvider(page, performer, performerEmail);
  await page.goto("/equipment/new");
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
  const equipmentPath = new URL(page.url()).pathname;
  await equipment.getByRole("link", { name: "Add work", exact: true }).press("Enter");
  const addWork = page.getByRole("dialog", { name: /^Add work/ });
  await addWork.getByLabel(/^What needs doing/).fill(title);
  await addWork.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const taskPath = new URL(page.url()).pathname;
  await bookVisit(page, task, desk);
  const appointment = task.getByRole("region", { name: "Booking paperwork" });
  await appointment.getByRole("button", { name: "Add invoice or report" }).click();
  await expect(appointment).toContainText(`Booked with ${desk}`);
  await expect(appointment.locator('[name="providerId"]')).toHaveValue("");
  await appointment.getByRole("button", { name: "Cancel service record" }).click();

  await page.goto(equipmentPath);
  const provider = page.getByRole("dialog", { name: "Provider", exact: true });
  for (const tab of ["Overview", "Maintenance"]) {
    if (tab === "Maintenance") await page.setViewportSize({ width: 390, height: 844 });
    await equipment.getByRole("tab", { name: tab, exact: true }).press("Enter");
    const panel = equipment.getByRole("tabpanel", { name: tab, exact: true });
    const row = panel.getByRole("listitem").filter({ has: page.getByRole("link", { name: title, exact: true }) });
    const contact = row.getByRole("link", { name: desk, exact: true });
    await expect(contact).toHaveAttribute("href", deskPath);
    await expect(row.getByRole("link", { name: title, exact: true })).toHaveAttribute("href", taskPath);
    await expect(row).toContainText(`Appointment agreed with ${desk}`);
    const source = page.url();
    if (tab === "Maintenance") await clickPhoneTarget(contact);
    else await contact.press("Enter");
    await expect(provider.getByRole("link", { name: deskEmail, exact: true })).toHaveAttribute("href", `mailto:${deskEmail}`);
    const back = provider.getByRole("button", { name: "Back to equipment", exact: true });
    if (tab === "Maintenance") await clickPhoneTarget(back);
    else await back.press("Enter");
    await expect(page).toHaveURL(source);
    await expect(equipment.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
  }

  await equipment.getByRole("link", { name: title, exact: true }).press("Enter");
  await task.getByRole("link", { name: desk, exact: true }).press("Enter");
  await provider.getByRole("button", { name: "Back to task", exact: true }).press("Enter");
  await expect(page).toHaveURL(taskPath);
  await task.getByRole("button", { name: "Complete…", exact: true }).press("Enter");
  const record = page.getByRole("dialog", { name: "Record work", exact: true });
  await record.getByRole("button", { name: "Change details or add notes", exact: true }).press("Enter");
  const note = record.getByRole("textbox", { name: "Notes", exact: true });
  await note.fill("Checked the pump seal.");
  const who = record.getByRole("combobox", { name: /^Who did it/ });
  await who.click();
  await page.getByRole("option", { name: new RegExp(`^${performer}`) }).click();
  await record.getByRole("button", { name: "They did the work" }).press("Enter");
  await expect(who).toContainText(desk);
  await record.getByRole("button", { name: "Undo choice" }).press("Enter");
  await expect(who).toContainText(performer);
  await expect(note).toHaveValue("Checked the pump seal.");
  await record.getByRole("button", { name: "Record completion", exact: true }).press("Enter");
  await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toBeVisible();

  await page.goto(performerPath);
  await expect(provider.getByRole("link", { name: "Provider directory", exact: true })).toHaveAttribute("href", "/providers");
  await provider.getByRole("button", { name: "Archive", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Archive provider", exact: true }).press("Enter");
  await expect(provider.getByText("Archived", { exact: true })).toBeVisible();

  await page.goto(equipmentPath);
  await equipment.getByText("Replace or take out of service", { exact: true }).press("Enter");
  await equipment.getByRole("button", { name: "Replace equipment", exact: true }).click();
  const replace = page.getByRole("dialog", { name: `Replace ${name}`, exact: true });
  await replace.getByRole("button", { name: "Record the replacement", exact: true }).press("Enter");
  await expect(page).toHaveURL(url => url.pathname.startsWith("/equipment/") && url.pathname !== equipmentPath);
  await equipment.getByRole("tab", { name: "History", exact: true }).press("Enter");
  const history = equipment.getByRole("tabpanel", { name: "History" });
  const past = history.getByRole("listitem").filter({ has: page.getByRole("link", { name: title, exact: true }) });
  await expect(past.getByRole("link", { name: title, exact: true })).toHaveAttribute("href", /\/history\/completions\//);
  await expect(past).toContainText("On an earlier unit");
  await expect(past).toContainText("archived provider");
  await expect(past).toContainText("logged by Lucas");
  await expect(past.getByRole("link", { name: desk, exact: true })).toHaveCount(0);
  const technician = past.getByRole("link", { name: performer, exact: true });
  await expect(technician).toHaveAttribute("href", performerPath);
  const historyUrl = page.url();
  await clickPhoneTarget(technician);
  await expect(provider.getByRole("link", { name: performerEmail, exact: true })).toHaveAttribute("href", `mailto:${performerEmail}`);
  await clickPhoneTarget(provider.getByRole("button", { name: "Back to equipment", exact: true }));
  await expect(page).toHaveURL(historyUrl);
  await expect(history).toBeVisible();

  await past.getByRole("link", { name: title, exact: true }).click();
  const receipt = page.getByRole("dialog", { name: "Recorded completion", exact: true });
  const papers = receipt.getByRole("region", { name: "Work paperwork" });
  await papers.getByRole("button", { name: "Add invoice or report" }).press("Enter");
  await expect(papers.getByLabel("Record type", { exact: true })).toBeFocused();
  await expect(papers).toContainText(`Work by ${performer}`);
  await expect(papers).not.toContainText(`Booked with ${desk}`);
  await expect(papers.getByRole("list", { name: "Linked records" })).toContainText(name);
  await expect(papers.locator('[name="issuedOn"]')).toHaveValue("");
  await expect(papers.locator('[name="providerId"]')).toHaveValue("");
  await papers.getByRole("button", { name: "Use as issuer" }).click();
  await expect(papers.locator('[name="providerId"]')).toHaveValue(performerPath.split("/").pop()!);
  const number = `INV-${stamp}`;
  await papers.getByLabel("Document number").fill(number);
  const receiptPath = new URL(page.url()).pathname;
  let submissions = 0;
  await page.route(url => url.pathname === receiptPath, async route => {
    if (route.request().method() !== "POST" || !route.request().headers()["next-action"] || ++submissions !== 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await papers.getByRole("button", { name: "Save service record" }).press("Enter");
  await papers.getByRole("button", { name: "Confirm previous save" }).press("Enter");
  const filed = papers.getByRole("link", { name: number, exact: true });
  await expect(filed).toBeFocused();
  await filed.press("Enter");
  const saved = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(saved.getByRole("link", { name, exact: true })).toHaveAttribute("href", equipmentPath);
  await expect(saved.getByRole("link", { name: performer, exact: true })).toHaveAttribute("href", performerPath);
  await page.goto(receiptPath);
  await expect(papers.getByRole("link", { name: number })).toHaveCount(1);
  await page.goto(taskPath);
  await expect(task.getByRole("link", { name: number })).toBeVisible();
  await page.goto(performerPath);
  await expect(provider.getByRole("link", { name: number })).toBeVisible();
});
