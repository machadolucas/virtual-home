import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

const equipment = (page: Page) => page.getByRole("dialog", { name: "Equipment", exact: true });
const work = (page: Page) => page.getByRole("dialog", { name: /^Add work/ });
const target = (page: Page) => work(page).getByRole("combobox", { name: /^What it is attached to/ });
const title = (page: Page) => work(page).getByLabel(/^What needs doing/);

async function createUnit(page: Page, name: string) {
  const form = page.getByRole("dialog", { name: "New equipment", exact: true });
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
  await expect(equipment(page).getByRole("heading", { name, exact: true })).toBeVisible();
  return new URL(page.url()).pathname;
}

test("equipment starts a task on its own unit and Back restores the maintenance tab", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const unit = `Fixture pump ${Date.now()}`;
  const path = await createUnit(page, unit);
  const add = equipment(page).getByRole("link", { name: "Add work", exact: true });
  await expect(equipment(page).getByRole("tabpanel", { name: "Overview" }).getByRole("link", { name: "Add work" })).toHaveAttribute("href", `/tasks/new?equipment=${path.split("/").at(-1)}`);
  await equipment(page).getByRole("tab", { name: "Maintenance" }).click();
  await add.press("Enter");
  await expect(target(page)).toHaveText(unit);
  await expect(work(page).getByRole("button", { name: "Repeat or add details" })).toBeVisible();
  const taskName = `Inspect ${unit}`;
  await title(page).fill(taskName);
  await page.goBack();
  await expect(equipment(page).getByRole("tab", { name: "Maintenance" })).toHaveAttribute("aria-selected", "true");
  await add.click();
  await expect(title(page)).toHaveValue(taskName);
  await work(page).getByRole("button", { name: "Create task" }).click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: taskName, exact: true })).toBeVisible();
  await expect(task.locator("dd").filter({ hasText: unit })).toBeVisible();
  await page.goBack();
  await expect(title(page)).toHaveValue("");
  await expect(target(page)).toHaveText(unit);
  await work(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL("/equipment");
});

test("Today and two equipment records retain separate drafts and edited targets", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/tasks/new" });
  await title(page).fill("Household draft");
  await work(page).getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("link", { name: "Equipment", exact: true }).first().click();
  const recordLink = (name: string) => page.getByRole("main").getByRole("link", { name: new RegExp(`^${name}\\b`) });
  for (const name of ["Yard lamp", "Eave spot"]) {
    await recordLink(name).click();
    await equipment(page).getByRole("tab", { name: "Maintenance" }).click();
    await equipment(page).getByRole("link", { name: "Add work" }).click();
    await expect(title(page)).toHaveValue("");
    await expect(target(page)).toHaveText(name);
    await title(page).fill(`Check ${name}`);
    if (name === "Yard lamp") {
      await target(page).click();
      await page.getByRole("option", { name: /^Porch light\b/ }).click();
    }
    await work(page).getByRole("button", { name: "Close", exact: true }).click();
    await expect(page).toHaveURL("/equipment");
  }
  const drafts = page.locator("details.vh-record-drafts");
  await drafts.locator("summary").click();
  await drafts.getByRole("link", { name: "Add work for Yard lamp", exact: true }).click();
  await expect(title(page)).toHaveValue("Check Yard lamp");
  await expect(target(page)).toHaveText("Porch light");
  await work(page).getByRole("button", { name: "Close", exact: true }).click();
  await drafts.getByRole("link", { name: "Add work", exact: true }).click();
  await expect(title(page)).toHaveValue("Household draft");
  await expect(target(page)).toContainText("Choose equipment");
});

test("direct links recover from unavailable equipment and a retirement during editing", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const unit = `Retiring fixture ${Date.now()}`;
  const path = await createUnit(page, unit);
  const url = await equipment(page).getByRole("link", { name: "Add work" }).getAttribute("href");
  if (!url) throw new Error("Missing contextual Add work destination");
  await page.goto(url);
  await expect(target(page)).toHaveText(unit);
  await title(page).fill("Inspect spare unit");

  const other = await context.newPage();
  await other.goto(path);
  const record = equipment(other);
  await record.getByText("Replace or take out of service", { exact: true }).click();
  await record.getByRole("button", { name: "Take out of service" }).click();
  const retire = other.getByRole("dialog", { name: `Take ${unit} out of service` });
  await retire.getByRole("radio", { name: /^Retired in place/ }).check();
  await retire.getByRole("button", { name: "Record it" }).click();
  await expect(retire).toBeHidden();
  await record.getByRole("tab", { name: "Maintenance" }).click();
  await expect(record.getByRole("link", { name: "Add work" })).toHaveCount(0);

  await work(page).getByRole("button", { name: "Create task" }).click();
  await expect(work(page).getByRole("alert")).toContainText("Choose another target");
  await expect(title(page)).toHaveValue("Inspect spare unit");
  await target(page).click();
  await page.getByRole("option", { name: /^Yard lamp\b/ }).click();
  await work(page).getByRole("button", { name: "Create task" }).click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByText("Yard lamp", { exact: true })).toBeVisible();
  await task.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL("/today");

  for (const unavailable of [url, "/tasks/new?equipment=missing-fixture", `${url}&equipment=other`]) {
    await page.goto(unavailable);
    await expect(target(page)).toContainText("Choose equipment");
    await expect(target(page)).toHaveAccessibleDescription(/This equipment is unavailable/);
    await expect(work(page).getByRole("button", { name: "Create task" })).toBeDisabled();
  }
});
