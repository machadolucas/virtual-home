import { expect, test } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("New plan requires a target and a starting point, retaining advanced details in the draft", async ({ page }) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/supplies/new" });
  const partName = `Plan fixture part ${Date.now()}`;
  await page.getByLabel(/^Name/).fill(partName);
  await page.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page.getByRole("heading", { name: partName, exact: true })).toBeVisible();

  const origin = "/plans?context=plan-fixture";
  await page.goto(origin);
  const open = page.getByRole("main").getByRole("link", { name: "New plan", exact: true });
  await open.press("Enter");
  const editor = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  const title = editor.getByLabel(/^What needs doing/);
  const target = editor.getByRole("combobox", { name: /^What it is attached to/ });
  const save = editor.getByRole("button", { name: "Create the plan", exact: true });
  const schedule = editor.getByRole("radiogroup", { name: "Kind of schedule", exact: true });
  const starting = editor.getByRole("radiogroup", { name: "Starting point", exact: true });
  const details = editor.locator("summary").filter({ hasText: "More plan details" });
  const note = editor.getByLabel("Notes", { exact: true });
  const preview = editor.locator("section").filter({ has: page.getByRole("heading", { name: "Next three dates" }) }).last();
  const taskName = `Recurring inspection ${Date.now()}`;
  const today = localDateOf(Date.now(), "Europe/Helsinki");

  await expect(editor.getByRole("heading", { level: 1 })).toHaveText("New maintenance plan");
  await expect(target).toContainText("Choose equipment, system or place");
  await expect(schedule.getByRole("radio")).toHaveCount(2);
  await expect(starting.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(note).toBeHidden();
  await expect(editor.getByRole("combobox", { name: "Instructions", exact: true })).toBeHidden();
  await expect(preview).toBeHidden();
  await title.fill("Puhdista ilmanvaihto kolmen kuukauden välein");
  const every = editor.getByRole("spinbutton", { name: /^Every/ });
  const originalInterval = await every.inputValue();
  await editor.getByRole("button", { name: "Repeat every 3 months" }).press("Enter");
  await expect(title).toHaveValue("Puhdista ilmanvaihto");
  await expect(every).toHaveValue("3");
  await expect(starting.getByRole("radio", { checked: true })).toHaveCount(0);
  await title.fill(taskName);
  await editor.getByRole("button", { name: "Undo interval" }).press("Enter");
  await expect(title).toHaveValue(taskName);
  await expect(every).toHaveValue(originalInterval);
  await expect(save).toBeDisabled();
  await expect(save).toHaveAccessibleDescription(/Choose equipment/);

  await target.press("Space");
  await page.getByRole("searchbox", { name: "Search options", exact: true }).fill("Yard lamp");
  await page.getByRole("searchbox", { name: "Search options", exact: true }).press("Enter");
  await expect(target).toContainText("Yard lamp");
  await expect(save).toHaveAccessibleDescription(/Choose a starting point/);

  await editor.getByRole("button", { name: "Calendar and seasonal schedules" }).press("Enter");
  await schedule.getByRole("radio", { name: /^Inside a season/ }).check();
  await expect(editor.getByRole("combobox", { name: /^Window opens/ }).first()).toBeVisible();
  await schedule.getByRole("radio", { name: /^Repeat after each completion/ }).check();

  await starting.getByRole("radio", { name: /^Use the last-done date/ }).check();
  const baseline = editor.getByLabel(/^Last done on/);
  await expect(baseline).toBeEmpty();
  await expect(save).toBeDisabled();
  await baseline.fill(addDaysLocal(today, 1));
  await expect(editor.getByRole("alert")).toContainText("Choose today or an earlier date");
  await expect(save).toBeDisabled();
  const previous = addDaysLocal(today, -30);
  await baseline.fill(previous);
  await expect(preview.locator("ol > li")).toHaveCount(3);

  await editor.getByRole("button", { name: "More starting points", exact: true }).press("Enter");
  await expect(starting.getByRole("radio", { name: /^Roughly/ })).toBeVisible();
  await schedule.getByRole("radio", { name: /^Once only/ }).check();
  await expect(editor.getByLabel(/^Due date/)).toBeEmpty();
  await expect(save).toBeDisabled();
  await schedule.getByRole("radio", { name: /^Repeat after each completion/ }).check();
  await expect(baseline).toHaveValue(previous);

  await details.press("Enter");
  await note.fill("Use a dry cloth");
  await editor.getByRole("checkbox", { name: "This normally needs a professional", exact: true }).check();
  await expect(editor.getByRole("combobox", { name: "Usual provider", exact: true })).toBeVisible();
  await editor.getByRole("combobox", { name: "Part", exact: true }).click();
  await page.getByRole("option", { name: `${partName} pcs`, exact: true }).click();
  await editor.getByLabel(/^Quantity/).fill("2");
  await editor.getByRole("button", { name: "Add", exact: true }).click();
  await editor.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(url => url.pathname + url.search === origin);

  await open.press("Enter");
  await expect(title).toHaveValue(taskName);
  await expect(target).toContainText("Yard lamp");
  await expect(baseline).toHaveValue(previous);
  await expect(note).toHaveValue("Use a dry cloth");
  await expect(editor.getByRole("checkbox", { name: "This normally needs a professional", exact: true })).toBeChecked();
  await starting.getByRole("radio", { name: /^Start today/ }).check();
  await expect(preview.locator("ol > li")).toHaveCount(3);
  await title.press("Enter");

  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: taskName, exact: true })).toBeVisible();
  await expect(plan.getByText("1 task", { exact: true })).toBeVisible();
  const deadline = plan.locator('a[href^="/tasks/"] time');
  await expect(deadline).toHaveText(`Due ${formatDate((await deadline.getAttribute("datetime"))!)}`);
  await expect(plan.getByText(formatDate(today), { exact: true })).toBeVisible();
  await expect(plan.locator("header").getByText("Use a dry cloth", { exact: true })).toBeVisible();
  await expect(plan.getByText("A start date chosen at setup.", { exact: true })).toBeVisible();
  await expect(plan.getByText("None. A starting point from setup is not a completion.", { exact: true })).toBeVisible();
  const materials = plan.locator("section").filter({ has: page.getByRole("heading", { name: "Parts this plan requires" }) });
  await expect(materials).toContainText(partName);
  await expect(materials).toContainText("2 pcs");

  const path = new URL(page.url()).pathname;
  const edit = plan.getByRole("button", { name: "Edit plan", exact: true });
  const editNotes = plan.getByLabel("Notes", { exact: true });
  await expect(plan.getByRole("heading", { name: "Next three dates" })).toHaveCount(0);
  await expect(editNotes).toHaveCount(0);
  await edit.press("Enter");
  await expect(plan.getByRole("heading", { name: "Edit maintenance plan", exact: true })).toBeFocused();
  await expect(page).toHaveURL(path);
  await editNotes.fill("Use a clean brush");
  await plan.getByRole("button", { name: "View plan", exact: true }).press("Enter");
  await expect(plan.locator("header").getByText("Use a dry cloth", { exact: true })).toBeVisible();
  await expect(plan.getByRole("heading", { name: "Next three dates" })).toHaveCount(0);
  await plan.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(url => url.pathname + url.search === origin);

  await page.getByRole("main").locator(`a[href="${path}"]`).first().press("Enter");
  await expect(plan.locator("header").getByText("Use a dry cloth", { exact: true })).toBeVisible();
  await edit.press("Enter");
  await expect(editNotes).toHaveValue("Use a clean brush");
  await plan.getByRole("button", { name: "Save changes", exact: true }).press("Enter");
  await expect(plan.locator("header").getByText("Use a clean brush", { exact: true })).toBeVisible();
  await expect(editNotes).toHaveCount(0);
});

test("a direct new plan can be cancelled or saved without a starting date for later setup", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans/new" });
  const editor = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  await editor.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/plans$/);

  await page.goto("/plans/new");
  const title = `Waiting for setup ${Date.now()}`;
  await editor.getByLabel(/^What needs doing/).fill(title);
  await editor.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await editor.getByRole("radio", { name: /^Ask me later/ }).check();
  await editor.getByRole("button", { name: "Create the plan", exact: true }).press("Enter");

  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(plan.getByText("None — the plan is waiting for a starting point.", { exact: true })).toBeVisible();
  const setup = plan.getByRole("button", { name: "Set a starting point", exact: true });
  const setStartingPoint = plan.getByRole("button", { name: "Set the starting point", exact: true });
  await expect(setStartingPoint).toHaveCount(0);
  await setup.press("Enter");
  await expect(plan.getByRole("heading", { name: "Set up the schedule", exact: true })).toBeFocused();
  await expect(plan.getByRole("radiogroup", { name: "Kind of schedule", exact: true })).toHaveCount(0);
  await expect(plan.getByLabel(/^What needs doing/)).toHaveCount(0);
  await expect(setStartingPoint).toBeDisabled();
  for (const hub of ["/today", "/plans"]) {
    await page.goto(hub);
    const row = page.getByRole("listitem").filter({ hasText: title });
    await row.getByRole("link", { name: /^Set (the )?starting point/i }).press("Enter");
    await expect(plan.getByRole("heading", { name: "Set up the schedule", exact: true })).toBeFocused();
    await plan.getByRole("button", { name: "View plan", exact: true }).click();
    await expect(setup).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(hub);
  }
  const setupLink = page.getByRole("link", { name: `Set starting point for ${title}`, exact: true });
  await page.getByRole("link", { name: title, exact: true }).press("Enter");
  await plan.getByRole("button", { name: "Edit plan", exact: true }).press("Enter");
  const notes = plan.getByLabel("Notes", { exact: true });
  await notes.fill("Keep the meter reading");
  await expect(notes).toBeFocused();
  await expect(notes).toHaveValue("Keep the meter reading");
  await plan.getByRole("button", { name: "View plan", exact: true }).click();
  await plan.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await setupLink.press("Enter");
  await expect(plan.getByRole("heading", { name: "Edit maintenance plan", exact: true })).toBeVisible();
  await expect(notes).toHaveValue("Keep the meter reading");
  page.once("dialog", dialog => dialog.accept());
  await plan.getByRole("button", { name: "Discard changes", exact: true }).press("Enter");
  await page.goBack();
  await setupLink.press("Enter");
  await expect(setStartingPoint).toBeVisible();
  await plan.getByRole("radio", { name: /^Start today/ }).check();
  await setStartingPoint.press("Enter");
  await expect(plan.getByText("A start date chosen at setup.", { exact: true })).toBeVisible();
  await expect(plan.locator('a[href^="/tasks/"]:visible').first()).toBeVisible();
  await expect(plan.getByRole("button", { name: "Set a starting point", exact: true })).toHaveCount(0);

  const planPath = new URL(page.url()).pathname;
  await plan.getByRole("button", { name: "Edit plan", exact: true }).press("Enter");
  await plan.getByRole("button", { name: "Cancel this plan", exact: true }).press("Enter");
  const cancel = page.getByRole("dialog", { name: "Cancel this plan", exact: true });
  await cancel.getByRole("button", { name: "Keep the plan", exact: true }).press("Enter");
  await expect(cancel).toBeHidden();
  await plan.getByRole("button", { name: "Cancel this plan", exact: true }).press("Enter");
  await cancel.getByLabel(/^Why/).fill("The fixture no longer needs this service");
  await cancel.getByRole("button", { name: "Cancel the plan", exact: true }).press("Enter");
  await expect(plan.getByText("The fixture no longer needs this service", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(url => url.pathname === planPath);
  await expect(plan.getByRole("button", { name: "Edit plan", exact: true })).toHaveCount(0);
});
