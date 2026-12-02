import { expect, test, type Page } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
import { loggedIn, login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

const equipment = (page: Page) => page.getByRole("dialog", { name: "Equipment", exact: true });
const schedule = (page: Page) => page.getByRole("dialog", { name: "Maintenance plan", exact: true });

test("resume waiting equipment schedules, protect the first saved date, and keep overdue work first", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  const unitName = `Fixture air handler ${info.project.name} ${Date.now()}`;
  await create.getByRole("textbox", { name: /^Name/ }).fill(unitName);
  await create.locator("summary").filter({ hasText: "Additional details" }).press("Enter");
  await create.getByRole("combobox", { name: "Installation date", exact: true }).click();
  await page.getByRole("option", { name: "Year only", exact: true }).click();
  await create.getByRole("textbox", { name: "Installation year", exact: true }).fill("2022");
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  await expect(equipment(page).getByRole("heading", { name: unitName, exact: true })).toBeVisible();
  const unitPath = new URL(page.url()).pathname;
  const overview = equipment(page).getByRole("tabpanel", { name: "Overview" });
  const maintenance = equipment(page).getByRole("tabpanel", { name: "Maintenance" });
  const inspection = "Check the intake filter";
  const service = "Inspect the fan belt";
  async function saveForLater(title: string, label: string) {
    await overview.getByRole("link", { name: label, exact: true }).press("Enter");
    const editor = page.getByRole("dialog", { name: `Schedule maintenance for ${unitName}`, exact: true });
    await editor.getByLabel(/^What needs doing/).fill(title);
    await editor.getByRole("radio", { name: /^Ask me later/ }).check();
    await editor.getByRole("button", { name: "Create the plan", exact: true }).press("Enter");
    await expect(schedule(page).getByRole("heading", { name: title, exact: true })).toBeVisible();
    const path = new URL(page.url()).pathname;
    await page.goto(unitPath);
    return path;
  }
  const planPath = await saveForLater(inspection, "Schedule maintenance");
  const setupLabel = `Set starting point for ${inspection}`;
  await expect(overview.getByRole("link", { name: setupLabel, exact: true })).toHaveAttribute("href", `${planPath}?view=setup`);
  await overview.getByRole("link", { name: setupLabel, exact: true }).press("Enter");
  await expect(schedule(page).getByRole("heading", { name: "Set up the schedule", exact: true })).toBeFocused();
  await page.goBack();
  await expect(overview).toBeVisible();
  await saveForLater(service, "Create another schedule");
  await expect(overview.getByRole("link", { name: /^Set starting point for/ })).toHaveCount(0);
  await overview.getByRole("button", { name: "View 2 schedules waiting for a starting point", exact: true }).press("Enter");
  await expect(equipment(page).getByRole("tab", { name: "Maintenance" })).toBeFocused();
  await expect(maintenance.getByRole("link", { name: /^Set starting point for/ })).toHaveCount(2);
  await maintenance.getByRole("link", { name: setupLabel, exact: true }).press("Enter");
  const today = localDateOf(Date.now(), "Europe/Helsinki");
  const lastDone = addDaysLocal(today, -730);
  await schedule(page).getByRole("button", { name: "More starting points", exact: true }).press("Enter");
  await expect(schedule(page).getByRole("radio", { name: "Use the equipment's install date (2022)", exact: true })).toBeDisabled();
  await schedule(page).getByRole("radio", { name: /^Use the last-done date/ }).check();
  await schedule(page).getByLabel(/^Last done on/).fill(lastDone);

  const peer = await loggedIn(browser, "marja", { next: unitPath });
  try {
    await equipment(peer.page).getByRole("tab", { name: "Maintenance" }).press("Enter");
    await equipment(peer.page).getByRole("link", { name: setupLabel, exact: true }).press("Enter");
    await schedule(peer.page).getByRole("radio", { name: /^Start today/ }).check();
    const submit = (p: Page) => schedule(p).getByRole("button", { name: "Set the starting point", exact: true });
    await submit(page).press("Enter");
    await expect(schedule(page).getByText("1 task", { exact: true })).toBeVisible();
    await submit(peer.page).press("Enter");
    await expect(schedule(peer.page).getByRole("alert")).toContainText("This plan is no longer waiting for a starting point");
    await expect(submit(peer.page)).toBeDisabled();
    await schedule(peer.page).getByRole("button", { name: "Discard my starting point and view the saved plan", exact: true }).press("Enter");
    await expect(schedule(peer.page).getByText(formatDate(lastDone), { exact: true })).toBeVisible();
    await expect(schedule(peer.page).getByText("1 task", { exact: true })).toBeVisible();
    await expect(schedule(peer.page).getByText("None. A starting point from setup is not a completion.", { exact: true })).toBeVisible();
  } finally {
    await peer.context.close();
  }
  await page.goBack();
  await expect(maintenance).toBeVisible();
  await expect(maintenance.getByRole("link", { name: setupLabel, exact: true })).toHaveCount(0);
  await expect(maintenance.getByRole("link", { name: `Set starting point for ${service}`, exact: true })).toBeVisible();
  await expect(maintenance.getByRole("list", { name: "Open tasks" })).toContainText("Overdue");
  await equipment(page).getByRole("tab", { name: "Overview" }).press("Enter");
  await expect(overview.getByRole("link", { name: inspection, exact: true })).toBeVisible();
  await expect(overview.getByRole("link", { name: /^Set starting point for/ })).toHaveCount(0);
});

test("an open setup keeps the original unit and cadence until the member reviews the changed plan", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans/new" });
  const editor = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  const title = `Fixture guard ${info.project.name} ${Date.now()}`;
  await editor.getByLabel(/^What needs doing/).fill(title);
  await editor.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /^Yard lamp\b/ }).click();
  await editor.getByRole("radio", { name: /^Ask me later/ }).check();
  await editor.getByRole("button", { name: "Create the plan", exact: true }).press("Enter");
  await expect(schedule(page).getByRole("heading", { name: title, exact: true })).toBeVisible();
  const path = new URL(page.url()).pathname;
  const start = () => schedule(page).getByRole("button", { name: "Set a starting point", exact: true }).press("Enter");
  await start();
  await expect(schedule(page).getByText(/Yard lamp.*Every 6 months after completion/)).toBeVisible();
  await schedule(page).getByRole("radio", { name: /^Start today/ }).check();

  const peer = await loggedIn(browser, "marja", { next: path });
  try {
    await schedule(peer.page).getByRole("button", { name: "Edit plan", exact: true }).press("Enter");
    await schedule(peer.page).getByRole("combobox", { name: /^What it is attached to/ }).click();
    await peer.page.getByRole("option", { name: /^Eave spot\b/ }).click();
    await schedule(peer.page).getByRole("spinbutton", { name: /^Every/ }).fill("3");
    await schedule(peer.page).getByRole("button", { name: "Save changes", exact: true }).press("Enter");
    await expect(schedule(peer.page).locator("dd").filter({ hasText: /^Every 3 months after completion$/ })).toBeVisible();
  } finally {
    await peer.context.close();
  }
  const submit = schedule(page).getByRole("button", { name: "Set the starting point", exact: true });
  await submit.press("Enter");
  await expect(schedule(page).getByRole("alert")).toContainText("The target or schedule changed");
  await expect(submit).toBeDisabled();
  await schedule(page).getByRole("button", { name: "Discard my starting point and view the saved plan", exact: true }).press("Enter");
  await expect(schedule(page).getByText("Every 3 months after completion", { exact: true })).toBeVisible();
  await start();
  await expect(schedule(page).getByText(/Eave spot.*Every 3 months after completion/)).toBeVisible();
  await schedule(page).getByRole("radio", { name: /^Start today/ }).check();
  await submit.press("Enter");
  await expect(schedule(page).getByText("1 task", { exact: true })).toBeVisible();
});
