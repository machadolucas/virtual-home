import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { login, nextClientIp, openContext } from "./fixtures";
import { openGaugeTask, openProcedureTask, publishGaugeProcedure } from "./helpers/procedureTask";
import { disableServiceWorkerRegistration } from "./helpers/house";
import { syntheticPdf } from "../helpers/pdf";

async function dropFirstWorkReply(page: Page) {
  const requests: string[] = [];
  await page.route(url => url.pathname === "/tasks/new", async route => {
    const request = route.request();
    const body = request.postData();
    if (!request.headers()["next-action"] || !body?.includes('"workRequestId"')) return route.continue();
    requests.push(body);
    if (requests.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  return requests;
}

for (const repeat of [false, true]) {
  test(`confirm an interrupted ${repeat ? "schedule" : "task"} without changing or duplicating it`, async ({ page, browser }, info) => {
    await disableServiceWorkerRegistration(page);
    await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
    await login(page, "lucas", { next: "/tasks/new" });
    const form = page.getByRole("dialog", { name: "Add work", exact: true });
    const name = `Inspect perimeter ${info.project.name} ${Date.now()}`;
    const title = form.getByLabel(/^What needs doing/);
    await title.fill(name + (repeat ? " every three months" : ""));
    await form.getByRole("combobox", { name: /^What it is attached to/ }).click();
    await page.getByRole("option", { name: /^Whole property\b/ }).click();
    if (repeat) await form.getByRole("button", { name: "Repeat every 3 months" }).click();
    const requests = await dropFirstWorkReply(page);
    await form.getByRole("button", { name: repeat ? "Create repeating task" : "Create task", exact: true }).click();
    const confirm = form.getByRole("button", { name: repeat ? "Confirm original schedule" : "Confirm original task", exact: true });
    await expect(confirm).toBeEnabled();
    await expect(title).toBeDisabled();
    await expect(title).toHaveValue(name);
    await expect(form.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await expect(form.getByRole("alert")).toContainText("The save was not confirmed");
    await expect(form.getByRole("alert")).toBeFocused();
    await expect(form.getByRole("alert")).toBeInViewport({ ratio: 0.99 });
    const alertBounds = await form.getByRole("alert").boundingBox();
    expect(alertBounds!.y + alertBounds!.height).toBeLessThanOrEqual((await confirm.boundingBox())!.y);
    await info.attach(repeat ? "recover-schedule" : "recover-task", {
      body: await page.screenshot({ animations: "disabled" }), contentType: "image/png",
    });
    if (!repeat) {
      // Exercise the server check during the gap before the session monitor reloads the tab.
      await page.route("**/api/session/identity", route => route.abort());
      const original = await page.context().cookies();
      const other = await openContext(browser);
      try {
        await login(await other.newPage(), "marja");
        await page.context().addCookies(await other.cookies());
        await confirm.click();
        await expect(form.getByRole("alert")).toContainText("under the original account");
        await expect(title).toBeDisabled();
        await expect(confirm).toBeEnabled();
      } finally {
        await page.context().addCookies(original);
        await page.unroute("**/api/session/identity");
        await other.close();
      }
    }
    await confirm.click();
    const result = page.getByRole("dialog", { name: repeat ? "Maintenance plan" : "Task", exact: true });
    await expect(result.getByRole("heading", { name, exact: true })).toBeVisible();
    expect(requests).toHaveLength(repeat ? 2 : 3);
    expect(requests[0]).toContain('"expectedAccountId"');
    expect(new Set(requests).size).toBe(1);
    await page.goto("/today");
    await expect(page.getByRole("link", { name, exact: true })).toHaveCount(1);
  });
}

test("edit a plan across tabs and confirm a lost reply without overwriting newer changes", async ({ page, context }, info) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans/new" });
  const name = `Replace screen ${info.project.name} ${Date.now()}`;
  await page.getByLabel(/^What needs doing/).fill(name);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.getByRole("radio", { name: /^Start today/ }).check();
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  const view = (p: Page) => p.getByRole("dialog", { name: "Maintenance plan", exact: true });
  const edit = (p: Page) => view(p).getByRole("button", { name: "Edit plan", exact: true });
  const title = (p: Page) => view(p).getByLabel(/^What needs doing/);
  const save = (p: Page) => view(p).getByRole("button", { name: "Save changes", exact: true });
  const heading = (p: Page, name: string) => view(p).getByRole("heading", { name, exact: true });
  await expect(heading(page, name)).toBeVisible();
  const path = new URL(page.url()).pathname;
  const peer = await context.newPage();
  try {
    await disableServiceWorkerRegistration(peer);
    await peer.goto(path);
    await edit(page).click();
    await title(page).fill(name + " A");
    await edit(peer).click();
    await view(peer).getByRole("combobox", { name: /^Status/ }).click();
    await peer.getByRole("option", { name: "Paused", exact: true }).click();
    await save(peer).click();
    await expect(edit(peer)).toBeVisible();
    await save(page).click();
    await expect(heading(page, name + " A")).toBeVisible();
    await expect(view(page).getByText("Paused", { exact: true }).first()).toBeVisible();

    await edit(page).click();
    await title(page).fill(name + " B");
    await peer.reload();
    await edit(peer).click();
    await title(peer).fill(name + " C");
    await save(peer).click();
    await expect(heading(peer, name + " C")).toBeVisible();
    await save(page).click();
    const conflict = view(page).getByRole("alert");
    await expect(conflict).toContainText(name + " C");
    await expect(conflict).toContainText(name + " B");
    await expect(page.getByText("Plan saved.", { exact: true })).toHaveCount(0);
    await expect(title(page)).toHaveValue(name + " B");
    await expect(save(page)).toBeDisabled();
    await info.attach("plan-changes", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await conflict.getByRole("button", { name: "Keep my values" }).click();
    await expect(save(page)).toBeFocused();
    const requests: string[] = [];
    await page.route(url => url.pathname === path, async route => {
      const request = route.request();
      const body = request.postData();
      if (!request.headers()["next-action"] || !body?.includes('"editRequestId"')) return route.continue();
      requests.push(body);
      if (requests.length > 1) return route.continue();
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await save(page).press("Enter");
    const confirm = view(page).getByRole("button", { name: "Confirm original changes", exact: true });
    await expect(confirm).toBeEnabled();
    await expect(title(page)).toBeDisabled();
    await expect(view(page).getByRole("button", { name: "Cancel this plan" })).toBeDisabled();
    await peer.reload();
    await expect(heading(peer, name + " B")).toBeVisible();
    await edit(peer).click();
    await title(peer).fill(name + " D");
    await save(peer).click();
    await expect(heading(peer, name + " D")).toBeVisible();
    await confirm.click();
    await expect(edit(page)).toBeVisible();
    await expect(heading(page, name + " D")).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[0]).toBe(requests[1]);
  } finally {
    await peer.close();
  }
});

test("start work on the original unit from instructions shared through a manual", async ({ page, context }, info) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const name = `Loop sensor ${suffix}`;
  const title = `Change sensor filter ${suffix}`;
  const filename = `Filter manual ${suffix}.pdf`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).first().fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(unit.getByRole("heading", { name, exact: true })).toBeVisible();
  const unitUrl = new URL(page.url()).pathname;
  const unitId = unitUrl.split("/").at(-1)!;
  await unit.getByLabel("Choose a manual for this equipment").setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([title]),
  });
  await unit.getByRole("link", { name: filename, exact: true }).press("Enter");
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(file.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const fileUrl = new URL(page.url()).pathname;
  await file.getByText("Link to equipment or project", { exact: true }).press("Enter");
  await file.getByRole("combobox", { name: "Equipment or project", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search options" }).fill("Yard lamp");
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await file.getByRole("button", { name: "Link file", exact: true }).click();
  const lamp = file.getByRole("region", { name: "Linked records" }).getByRole("link", { name: "Yard lamp", exact: true });
  await expect(lamp).toBeVisible();
  const lampPath = new URL((await lamp.getAttribute("href"))!, page.url()).pathname;
  const from = "Create instructions from this page";
  await file.getByRole("button", { name: from }).click();
  const author = page.getByRole("dialog", { name: from, exact: true });
  await author.getByLabel(/^Title/).fill(title);
  await author.getByRole("textbox", { name: "Steps", exact: true }).fill("Change the filter.");
  await author.getByRole("button", { name: "Save instructions", exact: true }).click();
  const procedure = page.getByRole("dialog", { name: "Procedure", exact: true });
  const schedule = procedure.getByRole("link", { name: "Schedule maintenance", exact: true });
  await expect(schedule).toBeVisible();
  const instructions = unit.getByRole("list", { name: "Instructions from linked files" }).getByRole("link", { name: title });
  await page.goto(lampPath);
  await instructions.click();
  await schedule.click();
  const draft = page.getByRole("dialog", { name: `Schedule maintenance from ${title}` });
  const target = draft.getByRole("combobox", { name: /^What it is attached to/ });
  await expect(target).toHaveText("Yard lamp");
  await expect(target).toHaveAccessibleDescription(/Selected from equipment/);
  await page.goto(unitUrl);
  await instructions.click();
  const taskLink = procedure.getByRole("link", { name: /^Start (a task with these instructions|another task)$/ });
  await expect(taskLink).toHaveAttribute("href", new RegExp("%3A" + unitId + "$"));
  await procedure.locator("summary").filter({ hasText: "Version history" }).press("Enter");
  await procedure.getByRole("link", { name: "v1", exact: true }).click();
  await procedure.getByRole("link", { name: "View current procedure" }).click();
  const originTime = await page.evaluate(() => performance.timeOrigin);
  await taskLink.click();
  const task = page.getByRole("dialog", { name: `Add work from ${title}`, exact: true });
  const taskTarget = task.getByRole("combobox", { name: /^What it is attached to/ });
  await expect(taskTarget).toHaveText(name);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(originTime);
  // Submit exactly as supplied by the procedure, without firing any field edit events.
  const requests = await dropFirstWorkReply(page);
  await task.getByRole("button", { name: "Create task", exact: true }).click();
  const confirm = task.getByRole("button", { name: "Confirm original task", exact: true });
  await expect(confirm).toBeEnabled();
  await page.goBack();
  await taskLink.click();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByRole("dialog", { name: "Task", exact: true }).getByRole("heading", { name: title, exact: true })).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
  await page.goto(unitUrl);
  await instructions.click();
  await taskLink.click();
  await expect(taskTarget).toHaveText(name);
  await task.getByLabel(/^What needs doing/).fill("Keep this title");
  await expect(taskTarget).toBeInViewport({ ratio: 0.99 });
  await info.attach("linked-instructions-task", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });

  const other = await context.newPage();
  await other.goto(fileUrl);
  const links = other.getByRole("region", { name: "Linked records" });
  const item = links.getByRole("listitem").filter({ hasText: name });
  other.once("dialog", alert => alert.accept());
  await item.getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(item).toHaveCount(0);
  await expect(links.getByRole("link", { name: "Yard lamp", exact: true })).toBeVisible();
  await other.close();
  await page.bringToFront();
  const save = task.getByRole("button", { name: "Create task", exact: true });
  await save.press("Enter");
  await expect(task.getByRole("alert").filter({ hasText: "The linked equipment changed" })).toBeVisible();
  await expect(taskTarget).toContainText("Choose equipment");
  await expect(task.getByLabel(/^What needs doing/)).toHaveValue("Keep this title");
  await expect(save).toBeDisabled();
});

test("keep tool details and choose a unit for a procedure note", async ({ page }, info) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const name = `Panel ${Date.now()}`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).first().fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const path = new URL(page.url()).pathname;
  await page.goto("/procedures");
  await page.getByRole("button", { name: "New procedure", exact: true }).click();
  await page.getByRole("dialog", { name: "New procedure", exact: true }).getByLabel(/^Title/).fill("Inspect " + name);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Procedure", exact: true });
  const button = (name: string) => record.getByRole("button", { name, exact: true });
  const save = button("Save procedure");
  await button("Add a step").press("Enter");
  await record.getByRole("textbox", { name: "Step 1 title", exact: true }).fill("Check fasteners");
  await button("Add a tool").press("Enter");
  const tool = record.getByRole("textbox", { name: "Tool 1 name", exact: true });
  const details = record.getByRole("textbox", { name: "Tool 1 notes", exact: true });
  const toolNotes = "Keep the soft cover on\nCheck the handle";
  await details.fill(toolNotes);
  await expect(save).toBeDisabled();
  await button("Name tool 1").press("Enter");
  await expect(tool).toBeFocused();
  await tool.fill("Pliers");
  await button("Add a reference").press("Enter");
  await record.getByRole("textbox", { name: /^Label/ }).fill("Fixture manual");
  const first = record.getByRole("spinbutton", { name: "First page" });
  const last = record.getByRole("spinbutton", { name: "Last page" });
  await last.fill("2");
  await button("Check first page of reference 1").press("Enter");
  await expect(first).toBeFocused();
  await first.fill("10");
  await expect(save).toBeDisabled();
  await button("Check last page of reference 1").press("Enter");
  await expect(last).toBeFocused();
  await last.fill("12");
  await button("Add a note").press("Enter");
  const unit = record.getByRole("combobox", { name: "Specific unit", exact: true });
  const note = record.getByLabel(/^Note/);
  await note.fill("Look behind the grille");
  await expect(save).toBeDisabled();
  await button("Choose a unit or model for note 1").press("Enter");
  await expect(unit).toBeFocused();
  await unit.press("Enter");
  await page.getByRole("option", { name: new RegExp(name) }).click();
  await note.fill("");
  await expect(save).toBeDisabled();
  await button("Write note 1").press("Enter");
  await expect(note).toBeFocused();
  await note.fill("Look behind the grille");
  await info.attach("procedure-unit", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await save.press("Enter");
  await expect(record.getByRole("link", { name, exact: true }).first()).toHaveAttribute("href", path);
  await button("Edit procedure").press("Enter");
  await expect(details).toHaveValue(toolNotes);
  await expect(last).toHaveValue("12");
  await expect(unit).toContainText(name);
  await expect(note).toHaveValue("Look behind the grille");
  await openProcedureTask(page, "Inspect " + name);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const otherNotes = task.locator("summary").filter({ hasText: "Notes for other units (1)" });
  await expect(otherNotes).toBeVisible();
  const specificNote = task.getByText("Look behind the grille", { exact: true });
  await expect(specificNote).toBeHidden();
  await otherNotes.press("Enter");
  await expect(specificNote).toBeVisible();
});

test("published procedures open for reading and tasks keep the version they started with", async ({ page }) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "lucas", { next: "/procedures" });
  const title = `Filter service ${Date.now()}`;
  const record = page.getByRole("dialog", { name: "Procedure", exact: true });
  const save = record.getByRole("button", { name: "Save procedure", exact: true });
  const edit = record.getByRole("button", { name: "Edit procedure", exact: true });
  const view = record.getByRole("button", { name: "View instructions", exact: true });
  const stepTitle = record.getByRole("textbox", { name: "Step 1 title", exact: true });

  await page.getByRole("button", { name: "New procedure", exact: true }).click();
  await page.getByRole("dialog", { name: "New procedure", exact: true }).getByLabel(/^Title/).fill(title);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page).toHaveURL(/\/procedures\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;

  // A brand-new draft opens directly in its editor.
  await record.getByRole("button", { name: "Add a step", exact: true }).press("Enter");
  await stepTitle.fill("Turn the unit off");
  await record.getByRole("button", { name: "Add a check", exact: true }).first().press("Enter");
  await record.getByRole("textbox", { name: "Checks for step 1 item 1", exact: true }).fill("Power is off");
  await record.getByRole("button", { name: "Add a check", exact: true }).last().press("Enter");
  await record.getByRole("textbox", { name: "Final checks item 1", exact: true }).fill("Check final pressure");
  await record.getByRole("combobox", { name: "Value required for Final checks item 1", exact: true }).click();
  await page.getByRole("option", { name: "A number", exact: true }).click();
  await record.getByRole("textbox", { name: "Unit for Final checks item 1", exact: true }).fill("Pa");
  await record.getByRole("button", { name: "Add a tool", exact: true }).press("Enter");
  await record.getByRole("textbox", { name: "Tool 1 name", exact: true }).fill("Inspection mirror");
  await record.getByRole("checkbox", { name: "Required", exact: true }).uncheck();
  await record.getByRole("button", { name: "Add a note", exact: true }).press("Enter");
  await record.getByLabel("Model name", { exact: true }).fill("Fixture model");
  await record.getByLabel(/^Note/).fill("The clip faces the grille");
  const addReference = record.getByRole("button", { name: "Add a reference", exact: true });
  for (const [label, url] of [["Unit guide", "https://example.test/guide"], ["Old guide", "ftp://example.test/old"]]) {
    await addReference.press("Enter");
    await record.getByRole("combobox", { name: "Kind", exact: true }).last().click();
    await page.getByRole("option", { name: "Link", exact: true }).click();
    await record.getByLabel(/^Label/).last().fill(label!);
    await record.getByLabel("Link", { exact: true }).last().fill(url!);
  }
  await save.press("Enter");
  await expect(record.getByText(/^1\s*Turn the unit off$/)).toBeVisible();
  await expect(record.getByText("v1 · current version", { exact: true })).toBeVisible();
  await expect(edit).toBeFocused();

  const taskPath = await openProcedureTask(page, title);
  await page.goto("/procedures");
  await page.getByRole("main").getByRole("link", { name: title, exact: true }).press("Enter");
  await expect(page).toHaveURL(path);
  const originalStep = record.getByText(/^1\s*Turn the unit off$/);
  const updatedStep = record.getByText(/^1\s*Turn the unit off at the isolator$/);
  await expect(originalStep).toBeVisible();
  await expect(record.getByText("Power is off", { exact: true })).toBeVisible();
  const supportingDetails = async () => {
    await expect(record.getByText(/Measurement \(Pa\)/)).toBeVisible();
    await expect(record.getByText(/Inspection mirror.*optional/)).toBeVisible();
    await expect(record.getByText("The clip faces the grille", { exact: true })).toBeVisible();
    await expect(record.getByRole("link", { name: "Open link for Unit guide", exact: true }))
      .toHaveAttribute("href", "https://example.test/guide");
    await expect(record.getByText("Old guide", { exact: true })).toBeVisible();
    await expect(record.getByRole("link", { name: "Open link for Old guide", exact: true })).toHaveCount(0);
  };
  await supportingDetails();
  await expect(record.getByRole("checkbox")).toHaveCount(0);
  await expect(save).toHaveCount(0);

  await edit.press("Enter");
  await expect(record.getByLabel(/^Title/)).toBeFocused();
  await expect(page).toHaveURL(path);
  await stepTitle.fill("Turn the unit off at the isolator");
  await record.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/procedures$/);
  await page.getByText("1 unsaved draft", { exact: true }).press("Enter");
  await page.getByRole("link", { name: "Procedure", exact: true }).press("Enter");
  await expect(stepTitle).toHaveValue("Turn the unit off at the isolator");
  const submissions: string[] = [];
  await page.route(path, async route => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    submissions.push(request.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await save.press("Enter");
  await expect(record.getByRole("alert")).toContainText("Confirm the previous save");
  await expect(stepTitle).toHaveValue("Turn the unit off at the isolator");
  await expect(stepTitle).toBeDisabled();
  await expect(edit).toHaveCount(0);
  await record.getByRole("button", { name: "Confirm previous save", exact: true }).press("Enter");
  await expect(updatedStep).toBeVisible();
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toBe(submissions[0]);
  await page.unroute(path);
  await expect(record.getByText("v2 · current version", { exact: true })).toBeVisible();
  await expect(edit).toBeFocused();

  await edit.press("Enter");
  await stepTitle.fill("Discard this temporary wording");
  page.once("dialog", dialog => dialog.accept());
  await view.press("Enter");
  await expect(updatedStep).toBeVisible();

  await record.getByText("Version history (2)", { exact: true }).press("Enter");
  const oldLink = record.getByRole("link", { name: "v1", exact: true });
  const oldPath = await oldLink.getAttribute("href");
  expect(oldPath).toMatch(/\?version=/);
  await oldLink.press("Enter");
  await expect(page).toHaveURL(/\?version=/);
  await expect(originalStep).toBeVisible();
  await expect(updatedStep).toHaveCount(0);
  await expect(edit).toHaveCount(0);

  await supportingDetails();
  const current = record.getByRole("link", { name: "View current procedure", exact: true });
  await current.press("Enter");
  await expect(page).toHaveURL(path);
  await expect(updatedStep).toBeVisible();
  await edit.press("Enter");
  await stepTitle.fill("Keep this draft when viewing v1");
  await page.goBack();
  await expect(page).toHaveURL(oldPath!);
  await expect(originalStep).toBeVisible();
  await expect(save).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(path);
  await expect(stepTitle).toHaveValue("Keep this draft when viewing v1");
  page.once("dialog", dialog => dialog.accept());
  await view.press("Enter");
  await expect(updatedStep).toBeVisible();

  await page.goto(oldPath!);
  await expect(originalStep).toBeVisible();
  await supportingDetails();
  await page.goto(path);
  await expect(updatedStep).toBeVisible();
  await edit.press("Enter");
  await expect(stepTitle).toHaveValue("Turn the unit off at the isolator");
  await record.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/procedures$/);
  await page.getByRole("main").getByRole("link", { name: title, exact: true }).press("Enter");
  await expect(updatedStep).toBeVisible();
  await expect(edit).toBeVisible();
  await expect(save).toHaveCount(0);

  const openTask = record.getByRole("region", { name: "Record checks and readings" }).getByRole("link");
  await expect(openTask).toHaveAttribute("href", taskPath);
  await expect(openTask).toContainText("Yard lamp");
  await expect(openTask).toContainText("Uses version 1");
  await openTask.press("Enter");
  await expect(page).toHaveURL(taskPath);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByText(/version 1 \(the version this task was created with\)/)).toBeVisible();
  await expect(task.getByRole("button", { name: /^Turn the unit off at the isolator/ })).toHaveCount(0);
  const check = task.getByRole("checkbox", { name: "Power is off", exact: true });
  await check.press("Space");
  await expect(check).toBeChecked();
  await page.reload();
  await expect(check).toBeChecked();
});

async function openCompletionDetails(dialog: Locator) {
  const change = dialog.getByRole("button", { name: "Change details or add notes", exact: true });
  if (await change.getAttribute("aria-expanded") === "false") await change.click();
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

async function observeActivityStreams(page: Page) {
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
}

test("queue one refresh after returning to a hidden equipment list", async ({ page }) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await observeActivityStreams(page);
  await login(page, "lucas", { next: "/equipment" });
  const search = page.getByRole("searchbox", { name: "Filter equipment" });
  await search.fill("Garden");
  await page.waitForLoadState("load");
  const refreshes: Request[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/equipment" && request.headers().rsc &&
        !request.headers()["next-router-prefetch"] && request.method() === "GET") refreshes.push(request);
  });
  const hide = () => page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const show = () => page.evaluate(() => {
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const activity = () => page.evaluate(() => document.dispatchEvent(new Event("vh-test-occurrence-changed")));
  const settle = () => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 400)));
  await activity();
  await hide(); // Hidden between the activity and the debounce callback.
  await settle();
  await activity();
  await activity();
  await settle();
  expect(refreshes).toHaveLength(0);
  await show();
  await expect.poll(() => refreshes.length).toBe(1);
  await expect(search).toHaveValue("Garden");
  await hide();
  await show();
  await settle();
  expect(refreshes).toHaveLength(1);
});

test("task action failures preserve the procedure reading, completion draft and keyboard focus", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await observeActivityStreams(page);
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
  await expect(notes).toBeDisabled();
  await dialog.getByRole("button", { name: "Confirm previous submission", exact: true }).click();
  const originalKey = (await firstRequest).postData()?.match(/"requestId":"([^"]+)"/)?.[1];
  const retryKey = (await retryRequest).postData()?.match(/"requestId":"([^"]+)"/)?.[1];
  expect(originalKey).toBeTruthy();
  expect(retryKey).toBe(originalKey);
  await expect(dialog.getByRole("alert")).toContainText("The connection was interrupted");
  await dialog.getByRole("button", { name: "Discard draft", exact: true }).click();
  await expect(complete).toBeFocused();
  await complete.press("Enter");
  await openCompletionDetails(dialog);
  await expect(notes).toBeEmpty();
});

test("keep a longer personal snooze off the Today shortcut", async ({ page }, info) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/tasks/new" });
  const title = `Clean the screen ${info.project.name} ${Date.now()}`;
  const form = page.getByRole("dialog", { name: "Add work", exact: true });
  await form.getByLabel(/^What needs doing/).fill(title);
  await form.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /^Whole property\b/ }).click();
  await form.getByRole("button", { name: "Create task", exact: true }).click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const path = new URL(page.url()).pathname;
  await page.goto("/today");
  const quick = page.getByRole("button", { name: `Snooze the reminder for ${title} by one day`, exact: true });
  await expect(quick).toBeVisible();
  await page.goto(path);
  const open = task.getByRole("button", { name: "Snooze", exact: true });
  await open.click();
  const snooze = page.getByRole("dialog", { name: "Snooze the reminder", exact: true });
  await snooze.getByRole("radio", { name: "For three days" }).click();
  await snooze.getByRole("button", { name: "Snooze", exact: true }).click();
  await expect(snooze).toBeHidden();
  await page.goto("/today");
  const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: title, exact: true }) });
  await expect(row).toContainText("Your reminder is snoozed until");
  await expect(quick).toHaveCount(0);
  await row.getByRole("link", { name: title, exact: true }).click();
  await open.click();
  await expect(snooze.getByRole("radio", { name: "Until tomorrow" })).toBeEnabled();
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
  const submitAndReadKey = async (retry = false) => {
    const request = page.waitForRequest(isAction);
    if (retry) await dialog.getByRole("button", { name: "Confirm previous submission", exact: true }).click();
    else await submit.click();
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
  expect(await submitAndReadKey(true)).toBe(originalKey);
  await dialog.getByRole("button", { name: "Discard draft", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(draft).toHaveCount(0);
});

test("the receipt protects a follow-up when someone starts the next procedure", async ({ page }, info) => {
  page.setDefaultTimeout(10_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const title = `Gauge cycle ${info.project.name}`;
  await publishGaugeProcedure(page, title);
  await page.goto("/tasks/new");
  const editor = page.getByRole("dialog", { name: "Add work", exact: true });
  await editor.getByLabel(/^What needs doing/).fill(`${title} every 3 months`);
  await editor.getByRole("button", { name: /^Repeat every 3 months/ }).click();
  await editor.getByRole("button", { name: "Whole property" }).click();
  await editor.getByRole("button", { name: "Adjust repeat or add details" }).click();
  await editor.getByRole("combobox", { name: "Instructions", exact: true }).click();
  await page.getByRole("option", { name: `${title} v1`, exact: true }).click();
  await editor.getByRole("button", { name: "Create the plan" }).click();
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await plan.locator('a[href^="/tasks/"]:visible').first().click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const finish = task.getByRole("button", { name: "Complete…", exact: true });
  const followup = task.getByRole("link", { name: new RegExp(`^Follow-up · ${title} · due`) });
  const record = async () => {
    await finish.click();
    await page.getByRole("dialog", { name: "Record work" }).getByRole("button", { name: "Record completion", exact: true }).click();
    await expect(followup).toBeVisible();
  };
  await record();
  const original = new URL(page.url()).pathname;
  const actions = task.getByText("Receipt actions", { exact: true });
  const undo = task.getByRole("button", { name: "Void this completion", exact: true });
  await actions.press("Enter");
  await undo.click();
  const dialog = page.getByRole("dialog", { name: "Void this completion" });
  await expect(dialog).toContainText(`cancel the follow-up “${title}” due`);
  await dialog.getByLabel(/^Why/).fill("Recorded on the wrong day");
  await info.attach("procedure-undo", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await dialog.getByRole("button", { name: "Void the completion", exact: true }).click();
  await expect(finish).toBeVisible();
  await record();
  const nextPath = await followup.getAttribute("href");
  expect(nextPath).toMatch(/^\/tasks\/[0-9a-f-]+$/);
  expect(nextPath).not.toBe(original);
  await followup.click();
  await expect(page).toHaveURL(nextPath!);
  // Both tasks have the same title and procedure while the previous sheet slides out.
  const next = task.locator(`[data-record-scope="${nextPath}"]`);
  await next.getByRole("button", { name: /^Check the cover/ }).click();
  await next.getByRole("button", { name: "Step done", exact: true }).click();
  await expect(next.getByText("1 of 2 steps")).toBeVisible();
  await page.goto(original);
  await expect(task.getByText(/This completion cannot be voided/)).toBeVisible();
  await expect(followup).toBeVisible();
  await actions.press("Enter");
  await expect(undo).toHaveCount(0);
  await expect(task.getByRole("button", { name: "Add receipt to project" })).toBeVisible();
});

test("edit procedure and plan supply amounts inline and start optional supplies at zero", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "lucas", { next: "/supplies/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const part = `Cover clip ${suffix}`;
  const title = `Check housing ${suffix}`;
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(part);
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  const clipPath = new URL(page.url()).pathname;
  await page.goto("/procedures");
  await page.getByRole("button", { name: "New procedure", exact: true }).click();
  await page.getByRole("dialog", { name: "New procedure", exact: true }).getByLabel(/^Title/).fill(title);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  const procedure = page.getByRole("dialog", { name: "Procedure", exact: true });
  await procedure.getByRole("button", { name: "Add a step", exact: true }).click();
  await procedure.getByRole("textbox", { name: "Step 1 title", exact: true }).fill("Check the cover");
  await procedure.getByRole("combobox", { name: "Part", exact: true }).click();
  await page.getByRole("option", { name: new RegExp(part) }).click();
  const amount = procedure.getByRole("textbox", { name: `Quantity of ${part}, in pcs`, exact: true });
  const save = procedure.getByRole("button", { name: "Save procedure", exact: true });
  await expect(amount).toHaveValue("1");
  await amount.fill("1.5");
  await expect(save).toBeDisabled();
  await expect(procedure.getByText("Use a whole number.", { exact: true })).toBeVisible();
  await amount.fill("2");
  await procedure.getByRole("checkbox", { name: "Required", exact: true }).uncheck();
  await info.attach("procedure-amount", { body: await page.screenshot(), contentType: "image/png" });
  await save.click();
  await expect(procedure.getByText("v1 · current version", { exact: true })).toBeVisible();
  await procedure.getByRole("button", { name: "Edit procedure", exact: true }).click();
  await expect(amount).toHaveValue("2");
  await expect(procedure.getByRole("checkbox", { name: "Required", exact: true })).not.toBeChecked();
  const taskPath = await openProcedureTask(page, title);
  await page.goto(clipPath);
  const outlook = page.locator("summary").filter({ hasText: "Shopping outlook" });
  await expect(outlook).toContainText("No purchase suggested");
  await outlook.press("Enter");
  const source = page.getByRole("list", { name: "Tasks using this supply" }).getByRole("link", { name: new RegExp(title) });
  await expect(source).toContainText("2 pcs");
  await expect(source).toContainText("Optional");
  await expect(source).toHaveAttribute("href", taskPath);
  await source.click();
  await page.getByRole("dialog", { name: "Task", exact: true }).getByRole("button", { name: "Complete…", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Record work" });
  await expect(record.getByRole("spinbutton", { name: `Quantity of ${part} used, in pcs` })).toHaveValue("0");

  await page.goto("/plans/new");
  const editor = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  await editor.getByLabel(/^What needs doing/).fill(`Clean cover ${suffix}`);
  await editor.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await editor.getByRole("radio", { name: /^Start today/ }).check();
  const details = editor.locator("summary").filter({ hasText: "More plan details" });
  await details.press("Enter");
  await editor.getByRole("button", { name: "New supply", exact: true }).click();
  const fluid = `Cleaner ${suffix}`;
  const dialog = page.getByRole("dialog", { name: "New supply for this work" });
  await dialog.getByRole("textbox", { name: /^Supply name/ }).fill(fluid);
  await dialog.getByRole("combobox", { name: "Unit", exact: true }).selectOption("l");
  await dialog.getByRole("button", { name: "Save supply and add to work" }).click();
  const litres = editor.getByRole("textbox", { name: `Quantity of ${fluid}, in l` });
  const createPlan = editor.getByRole("button", { name: "Create the plan", exact: true });
  await litres.clear();
  await details.press("Enter");
  await expect(createPlan).toBeDisabled();
  await details.press("Enter");
  await litres.fill("0,625");
  await createPlan.click();
  const saved = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(saved.getByRole("listitem").filter({ hasText: fluid })).toContainText("0.625 l · 0 l in stock");
  await expect(saved.getByRole("link", { name: "Yard lamp", exact: true }))
    .toHaveAttribute("href", /^\/equipment\/[^/]+\?tab=maintenance$/);
});

test("do a one-time task again with a fresh reading and a single new task", async ({ page, context }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  const title = `Seasonal gauge ${info.project.name} ${Date.now()}`;
  const original = await openGaugeTask(page, title);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const reading = task.getByRole("spinbutton", { name: "Gauge value", exact: true });
  await reading.fill("32");
  await task.getByRole("button", { name: "Step done", exact: true }).press("Enter");
  await expect(task.getByRole("button", { name: /^Check the cover/ })).toBeFocused();
  await task.getByRole("button", { name: "Complete…", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Record work" });
  await openCompletionDetails(record);
  await record.getByRole("textbox", { name: "Notes", exact: true }).fill("Only on the first visit");
  await record.getByRole("button", { name: "Record completion", exact: true }).click();
  const receipt = task.getByRole("region", { name: "Work receipt" });
  const again = receipt.getByRole("link", { name: "Do again", exact: true });
  await expect(again).toHaveAttribute("href", /^\/tasks\/new\?repeat=[0-9a-f-]+$/);
  const start = await again.getAttribute("href");
  const history = await receipt.getByRole("link", { name: "View in History" }).getAttribute("href");
  await again.click();
  const form = page.getByRole("dialog", { name: "Do again", exact: true });
  await expect(form.getByLabel(/^What needs doing/)).toHaveValue(title);
  await expect(form.getByRole("combobox", { name: /^What it is attached to/ })).toContainText("Yard lamp");
  await expect(form.getByRole("region", { name: "Task instructions" })).toContainText("v1");
  await expect(form.getByRole("button", { name: "Today", exact: true })).toHaveAttribute("aria-pressed", "true");
  await info.attach("repeat-work", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  const peer = await context.newPage();
  await disableServiceWorkerRegistration(peer);
  await peer.goto(start!);
  const other = peer.getByRole("dialog", { name: "Do again", exact: true });
  await other.getByRole("button", { name: "Tomorrow", exact: true }).click();
  const requests = await dropFirstWorkReply(page);
  await form.getByRole("button", { name: "Create task", exact: true }).click();
  await form.getByRole("button", { name: "Confirm original task", exact: true }).click();
  await expect(reading).toHaveValue("");
  await expect(task).not.toContainText("Only on the first visit");
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe(requests[1]);
  const created = new URL(page.url()).pathname;
  expect(created).not.toBe(original);
  await other.getByRole("button", { name: "Create task", exact: true }).click();
  await expect(other.getByRole("link", { name: "Open matching task" })).toHaveAttribute("href", created);
  await peer.close();
  await page.goto(history!);
  const entry = page.getByRole("dialog", { name: "Recorded completion", exact: true });
  await expect(entry.getByRole("link", { name: "Open matching task" })).toHaveAttribute("href", created);
  await page.goto(original);
  await expect(again).toHaveCount(0);
  await expect(receipt.getByRole("link", { name: "Open matching task" })).toHaveAttribute("href", created);
  await expect(receipt).toContainText("Only on the first visit");
  await receipt.getByText("Receipt actions", { exact: true }).press("Enter");
  await receipt.getByRole("button", { name: "Void this completion", exact: true }).click();
  const undo = page.getByRole("dialog", { name: "Void this completion" });
  await expect(undo).toContainText("Voiding this completion will leave both tasks open.");
  await expect(undo).not.toContainText("cancel the follow-up");
  await undo.getByRole("button", { name: "Keep it", exact: true }).click();
});

test("record a spare used during a procedure without editing the plan", async ({ page }, info) => {
  page.setDefaultTimeout(10_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  const title = `Replace gauge seal ${info.project.name}`;
  await publishGaugeProcedure(page, title);
  const spare = `Séal ring ${info.project.name}`;
  await page.goto("/supplies/new");
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(spare);
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  const supply = new URL(page.url()).pathname;
  await page.getByRole("button", { name: "Add purchase", exact: true }).click();
  const purchase = page.getByRole("dialog", { name: "Record a purchase", exact: true });
  await purchase.getByRole("textbox", { name: /^How much arrived/ }).fill("3");
  await purchase.getByRole("button", { name: "Record it", exact: true }).click();
  await expect(purchase).toBeHidden();

  await openProcedureTask(page, title);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Complete…", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Record work" });
  await expect(record).toContainText("Yard lamp");
  await expect(record.getByRole("searchbox")).toHaveCount(0);
  const add = record.getByRole("button", { name: "Add supply", exact: true });
  const result = record.getByRole("button", { name: `Add ${spare}`, exact: true });
  await add.click();
  await record.getByRole("searchbox", { name: "Search supplies" }).fill("ring seal");
  await result.click();
  const amount = record.getByRole("spinbutton", { name: `Quantity of ${spare} used, in pcs` });
  await expect(amount).toHaveValue("1");
  await record.getByRole("button", { name: `Remove ${spare}` }).click();
  await expect(amount).toHaveCount(0);
  await add.click();
  const retrySearch = record.getByRole("searchbox", { name: "Search supplies" });
  await expect(retrySearch).toBeFocused();
  await expect(retrySearch).toHaveValue("ring seal");
  await result.click();
  await amount.fill("2");
  await add.click();
  await expect(retrySearch).toHaveValue("");
  await record.getByRole("button", { name: "Close supply list" }).click();
  await expect(record.getByText("3 pcs in stock")).toBeVisible();
  await info.attach("procedure-extra-supply", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await record.getByRole("button", { name: "Record completion", exact: true }).click();
  const receipt = task.getByRole("region", { name: "Work receipt" });
  await expect(receipt.getByRole("listitem").filter({ hasText: spare })).toHaveText(`${spare}: 2 pcs`);
  await receipt.getByRole("link", { name: spare }).click();
  await expect(page).toHaveURL(supply);
  await page.getByRole("button", { name: "Count stock", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Count stock", exact: true })).toHaveAccessibleDescription(/1 pcs recorded on the shelf/);
  await page.goto("/today");
  const search = page.getByRole("combobox", { name: "Search the house" });
  await search.fill("Yard " + title);
  const matching = page.getByRole("group", { name: "Completed work", exact: true }).getByRole("option");
  await expect(matching).toHaveCount(1);
  await expect(matching).toContainText("Yard lamp");
  await matching.click();
  await expect(page).toHaveURL(/\/history\/completions\/[^/?]+$/);
  const receiptView = page.getByRole("dialog", { name: "Recorded completion", exact: true });
  const supplies = receiptView.getByRole("list", { name: "Recorded supplies" });
  await expect(supplies).toContainText("2 pcs");
  await expect(supplies.getByRole("link", { name: spare, exact: true })).toHaveAttribute("href", supply);
  await expect(receiptView.getByRole("link", { name: "Yard lamp", exact: true })).toHaveAttribute("href", /\?tab=maintenance$/);
  await info.attach("searched-receipt", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await supplies.getByRole("link", { name: spare, exact: true }).click();
  await expect(page).toHaveURL(supply);
});
