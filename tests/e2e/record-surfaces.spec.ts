import { expect, test } from "@playwright/test";
import { E2E_PLACEABLE_NAMES, login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("canonical record URLs render a closable modal over their hub, including unavailable records",async({page})=>{
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/equipment"});
  for(const [path,title,hub] of [
    ["/equipment/not-a-record","Equipment","/equipment"],
    ["/supplies/not-a-record","Supply","/supplies"],
    ["/projects/not-a-record","Project","/projects"],
    ["/plans/not-a-record","Maintenance plan","/plans"],
    ["/procedures/not-a-record","Procedure","/procedures"],
    ["/providers/not-a-record","Provider","/providers"],
    ["/documents/not-a-record","Document","/documents"],
    ["/tasks/not-a-record","Task","/today"],
  ]) {
    await page.goto(path!);
    const dialog=page.getByRole("dialog",{name:title!,exact:true});
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/This record is unavailable/)).toBeVisible();
    await dialog.getByRole("button",{name:"Close",exact:true}).click();
    await expect(page).toHaveURL(new RegExp(`${hub}$`));
    await expect(page.getByRole("dialog")).toBeHidden();
  }
});

test("mouse wheel scrolls the page inside a maintenance record overlay", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/plans"});
  await page.getByRole("link",{name:"New plan",exact:true}).click();
  const record=page.getByRole("dialog",{name:"New maintenance plan",exact:true});
  await expect(record).toBeVisible();
  const scrollArea=record.locator(".record-content > div");
  await expect.poll(()=>scrollArea.evaluate(element=>element.scrollHeight-element.clientHeight)).toBeGreaterThan(0);
  await record.evaluate(element=>Promise.all(element.getAnimations().map(animation=>animation.finished)));
  const box=await scrollArea.boundingBox();
  expect(box).toBeTruthy();
  await page.mouse.move(box!.x+box!.width/2,box!.y+box!.height/2);
  await page.mouse.wheel(0,600);
  await expect.poll(()=>scrollArea.evaluate(element=>element.scrollTop)).toBeGreaterThan(0);
  await expect(page.locator("main")).toContainText("Maintenance plans");
});

test("a select-only supply draft survives Close while reselecting its value stays clean", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/supplies" });
  const record = page.getByRole("dialog", { name: "New supply", exact: true });
  const unit = record.getByRole("combobox", { name: /^Unit/ });
  const draft = page.getByText("1 unsaved draft", { exact: true });
  const openNewSupply = () => page.getByRole("link", { name: "Add an item", exact: true }).click();

  await openNewSupply();
  await unit.click();
  await page.getByRole("option", { name: "pcs", exact: true }).click();
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(record).toBeHidden();
  await expect(draft).toHaveCount(0);

  await openNewSupply();
  await unit.press("Space");
  const search = page.getByRole("searchbox", { name: "Search options", exact: true });
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(unit).toHaveText("l");
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(record).toBeHidden();
  await draft.click();
  await page.getByRole("link", { name: "New supply", exact: true }).click();
  await expect(unit).toHaveText("l");

  page.once("dialog", (dialog) => dialog.accept());
  await record.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(draft).toHaveCount(0);
});

test("equipment editing stays local to its record and has explicit save and discard actions", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/equipment/new"});
  const create=page.getByRole("dialog",{name:"New equipment",exact:true});
  const originalName=`Edit flow ${Date.now()}`;
  await create.getByRole("textbox",{name:/^Name/}).first().fill(originalName);
  await create.getByRole("button",{name:"Add the equipment",exact:true}).first().click();
  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const record=page.getByRole("dialog",{name:"Equipment",exact:true});
  const recordPath=new URL(page.url()).pathname;

  await record.getByRole("button",{name:"Edit details",exact:true}).click();
  const name=record.getByRole("textbox",{name:/^Name/});
  await expect(name).toHaveValue(originalName);
  await expect(page).toHaveURL(recordPath);
  await expect(record.getByRole("button",{name:"Save changes",exact:true}).first()).toBeVisible();
  await expect(record.getByRole("button",{name:"Discard changes",exact:true}).first()).toBeVisible();
  await name.fill("Discarded equipment name");
  page.once("dialog",dialog=>dialog.accept());
  await record.getByRole("button",{name:"Discard changes",exact:true}).first().click();
  await expect(name).toBeHidden();
  await expect(record.getByRole("heading",{name:originalName,exact:true})).toBeVisible();
  await expect(page).toHaveURL(recordPath);

  await record.getByRole("button",{name:"Edit details",exact:true}).click();
  await record.getByRole("textbox",{name:/^Name/}).fill("Saved equipment name");
  await record.getByRole("button",{name:"Save changes",exact:true}).first().click();
  await expect(record.getByRole("heading",{name:"Saved equipment name",exact:true})).toBeVisible();
  await expect(page).toHaveURL(recordPath);
});

test("parked edits to two units keep distinct names even when both names are being edited", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment" });
  const units = E2E_PLACEABLE_NAMES.slice(0, 2);
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  const field = record.getByRole("textbox", { name: /^Name/ });
  const parked = page.locator(".vh-record-drafts");
  for (const unit of units) {
    await page.getByRole("main").getByRole("link", { name: new RegExp(`^${unit}`) }).press("Enter");
    await record.getByRole("button", { name: "Edit details", exact: true }).click();
    await field.fill(`Draft for ${unit}`);
    await expect(record.locator("[data-record-name]")).toHaveAttribute("title", unit);
    await record.getByRole("button", { name: "Close", exact: true }).click();
    await expect(record).toBeHidden();
  }
  await parked.getByText("2 unsaved drafts", { exact: true }).click();
  for (const unit of units) {
    await expect(parked.getByRole("link", { name: `Equipment ${unit}`, exact: true })).toBeVisible();
  }
  await parked.getByRole("link", { name: `Equipment ${units[0]}`, exact: true }).click();
  await expect(field).toHaveValue(`Draft for ${units[0]}`);
});

test("parked equipment records stop polling device controls and refresh when reopened", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.clock.install();
  await login(page, "lucas", { next: "/equipment/new" });
  const name = `Device polling fixture ${Date.now()}`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).first().fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).first().click();
  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const href = new URL(page.url()).pathname;
  const controlsUrl = `/api${href}/controls`;
  let polls = 0;
  await page.route(controlsUrl, (route) => {
    polls += 1;
    return route.fulfill({ json: { connected: true, entities: [] } });
  });
  await page.goto("/equipment");
  const link = page.getByRole("link").and(page.locator(`[href="${href}"]`));
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await link.click();
  await record.getByRole("tab", { name: "Connections", exact: true }).click();
  await expect.poll(() => polls).toBe(1);
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(record).toBeHidden();
  await page.clock.runFor(11_000);
  // Wait for this later request so the route handler has observed any polling requests sent above.
  await page.evaluate(() => fetch("/api/health"));
  expect(polls).toBe(1);
  await link.click();
  await expect(record.getByRole("tab", { name: "Connections", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => polls, { timeout: 2_000 }).toBe(2);
});

test("legacy completion URLs retain access through the canonical modal route",async({page})=>{
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/history"});
  const filters = "from=2026-01-01&to=2026-01-31&type=skipped&type=voided";
  await page.goto(`/history?completion=missing-completion&${filters}`);
  await expect(page).toHaveURL(`/history/completions/missing-completion?${filters}`);
  const dialog=page.getByRole("dialog",{name:"Recorded completion",exact:true});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Filters", exact: true })).toHaveCount(0);
  const exports = dialog.getByText("Export household history", { exact: true });
  const json = dialog.getByRole("link", { name: "Full maintenance record (JSON)", exact: true });
  await expect(json).toHaveCount(0);
  await exports.press("Enter");
  await expect(dialog.getByText("Both downloads cover all dates and targets across the household.")).toBeVisible();
  await expect(json).toHaveAttribute("href", "/api/exports/maintenance?format=json");
  await expect(dialog.getByRole("link", { name: "All completions (CSV)", exact: true }))
    .toHaveAttribute("href", "/api/exports/maintenance?format=csv&dataset=completions");
  await exports.press("Space");
  await expect(json).toHaveCount(0);
  await dialog.getByRole("button",{name:"Close",exact:true}).click();
  await expect(page).toHaveURL(`/history?${filters}`);
  const filterToggle = page.getByRole("button", { name: "Filters", exact: true });
  await expect(filterToggle).toHaveAccessibleDescription("1 Jan 2026 – 31 Jan 2026 · Voided completions, Skipped");
  await filterToggle.press("Enter");
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2026-01-01");
  await expect(page.getByRole("checkbox", { name: "Skipped", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Voided completions", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Completions", exact: true })).not.toBeChecked();
});

test("opening a house equipment record preserves its canvas, selection and camera",async({browser},info)=>{
  const {openHouseSession,vh,waitForStableFrames}=await import("./helpers/house");
  const {context,page}=await openHouseSession(browser);
  let placementId:string|undefined;
  try {
    const status=await vh(page).status();
    const endpoint=`/api/house-model/${status.modelId}/placements`;
    const options=await(await page.request.get(`${endpoint}?options=placeable`)).json();
    const equipment=options.placeable.find((item:{name:string})=>item.name==="Viewer test lamp");
    expect(equipment).toBeTruthy();
    const created=await page.request.put(endpoint,{data:{fingerprint:status.fingerprint,viewMode:"normal",placement:{equipmentId:equipment.assetId,floorId:"f-lower",position:[1,1,1],mount:{kind:"free",height:1},symbol:"sensor"}}});
    expect(created.ok()).toBe(true);placementId=(await created.json()).placement.id;
    await page.reload();await page.waitForFunction(()=>window.__vh?.status().phase==="ready");
    await page.getByRole("button",{name:"Fullscreen",exact:true}).click();
    await vh(page).select({kind:"equipment",id:placementId!});
    await waitForStableFrames(page,400);
    const canvas=await page.locator("canvas").elementHandle();
    const camera=await vh(page).camera();const selection=await page.evaluate(()=>window.__vh!.selection());const origin=page.url();
    await page.getByRole("link",{name:"Open full record",exact:true}).click();
    const record=page.getByRole("dialog",{name:"Equipment",exact:true});
    await expect(record).toBeVisible();
    const recordUrl=page.url();
    await record.getByRole("button",{name:"Edit details",exact:true}).click();
    const equipmentName=record.getByRole("textbox",{name:/^Name/});
    await expect(equipmentName).toBeVisible();
    await expect(page).toHaveURL(recordUrl);
    await equipmentName.fill("Unsaved context edit");
    page.once("dialog",dialog=>dialog.accept());
    await record.getByRole("button",{name:"Discard changes",exact:true}).first().click();
    await expect(equipmentName).toBeHidden();
    await record.getByRole("button",{name:"Edit details",exact:true}).click();
    await record.getByRole("button",{name:"Save changes",exact:true}).first().click();
    await expect(equipmentName).toBeHidden();
    await expect(page).toHaveURL(recordUrl);
    expect(await canvas!.evaluate(node=>node.isConnected && node===document.querySelector("canvas"))).toBe(true);
    await record.getByRole("button",{name:"Close",exact:true}).click();
    await expect(record).toBeHidden();await expect(page).toHaveURL(origin);
    expect(await canvas!.evaluate(node=>node.isConnected && node===document.querySelector("canvas"))).toBe(true);
    expect(await page.evaluate(()=>window.__vh!.selection())).toEqual(selection);
    expect((await vh(page).camera()).position).toEqual(camera.position);
    if(info.project.name.includes("phone"))await page.getByRole("dialog",{name:"Selected item",exact:true}).getByRole("button",{name:"Close",exact:true}).click();
    await expect(page.getByRole("button",{name:"Exit fullscreen",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Exit fullscreen",exact:true}).click();
  }finally{
    if(placementId)await page.request.delete(`/api/house-model/fixture-house/placements/${placementId}`);
    await context.close();
  }
});

test("static shopping and systems hubs are not mistaken for dynamic records",async({page})=>{
 await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
 await login(page,"lucas",{next:"/equipment"});
 await page.getByRole("main").getByRole("link",{name:"Systems",exact:true}).click();
 await expect(page).toHaveURL(/\/equipment\/systems$/);
 await expect(page.getByRole("heading",{name:"Systems",exact:true})).toBeVisible();
 await expect(page.getByRole("dialog")).toBeHidden();
 await page.locator('a[href="/supplies/shopping"]:visible').first().click();
 await expect(page).toHaveURL(/\/supplies\/shopping$/);
 await expect(page.getByRole("heading",{name:"Shopping list",exact:true})).toBeVisible();
 await expect(page.getByRole("dialog")).toBeHidden();
});

test("Close exits a related-record chain while Back and Forward traverse records",async({page},info)=>{
 await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
 await login(page,"lucas",{next:"/plans/new"});
 const title=`Record chain ${info.project.name} ${Date.now()}`;
 await page.getByLabel(/^What needs doing/).fill(title);
 await page.getByRole("combobox",{name:/^What it is attached to/}).click();
 await page.getByRole("option",{name:/Yard lamp/}).click();
 await page.getByRole("radio",{name:/^Once only/}).check();
 await page.getByLabel(/^Due date/).fill("2026-09-13");
 await page.getByRole("button",{name:"Create the plan",exact:true}).click();
 await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
 const planUrl=page.url();const planPath=new URL(planUrl).pathname;
 await page.goto("/plans?context=record-chain");const origin=page.url();
 await page.locator(`a[href="${planPath}"]:visible`).first().click();
 await expect(page.getByRole("dialog",{name:"Maintenance plan",exact:true})).toBeVisible();
 await page.getByRole("dialog",{name:"Maintenance plan",exact:true}).locator('a[href^="/tasks/"]:visible').first().click();
 await expect(page.getByRole("dialog",{name:"Task",exact:true})).toBeVisible();const taskUrl=page.url();
 await page.goBack();await expect(page).toHaveURL(planUrl);
 await expect(page.getByRole("dialog",{name:"Maintenance plan",exact:true})).toBeVisible();
 await page.goForward();await expect(page).toHaveURL(taskUrl);
 await page.getByRole("dialog",{name:"Task",exact:true}).getByRole("button",{name:"Close",exact:true}).click();
 await expect(page).toHaveURL(origin);await expect(page.getByRole("dialog")).toBeHidden();
 await expect(page.locator(`a[href="${planPath}"]:visible`).first()).toBeFocused();
});

for (const origin of ["creation page", "equipment list"]) {
  test(`replacement opens its successor from the ${origin} and keeps both records in history`, async ({ page }, info) => {
    await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
    await login(page, "lucas", { next: "/equipment/new" });
    const hub = new URL(origin === "equipment list" ? "/equipment?context=replace" : "/equipment", page.url()).href;
    const name = `Replace fixture ${info.project.name} ${Date.now()}`;
    const successor = `${name} successor`;
    const creation = page.getByRole("dialog", { name: "New equipment", exact: true });
    const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
    await creation.getByRole("textbox", { name: /^Name/ }).first().fill(name);
    await creation.getByRole("button", { name: "Add the equipment", exact: true }).first().click();
    await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
    const original = page.url();
    if (origin === "equipment list") {
      await page.goto(hub);
      await page.locator(`a[href="${new URL(original).pathname}"]:visible`).first().click();
      await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
    }

    const documentNavigations: string[] = [];
    page.on("request", request => {
      if (request.resourceType() === "document" && request.isNavigationRequest()) documentNavigations.push(request.url());
    });
    await equipment.getByText("Replace or take out of service", { exact: true }).press("Enter");
    await equipment.getByRole("button", { name: "Replace equipment", exact: true }).click();
    const replacement = page.getByRole("dialog", { name: `Replace ${name}`, exact: true });
    await replacement.getByRole("textbox", { name: /^Name/ }).fill(successor);
    await replacement.getByRole("button", { name: "Record the replacement", exact: true }).click();
    await expect(equipment.getByRole("heading", { name: successor, exact: true })).toBeVisible();
    await expect(replacement).toBeHidden();
    const updated = page.url();
    expect(updated).not.toBe(original);
    expect(new URL(updated).pathname).toMatch(/^\/equipment\/[0-9a-f-]+$/);
    expect(documentNavigations).toEqual([]);

    await page.goBack();
    await expect(page).toHaveURL(original);
    await expect(equipment.getByRole("link", { name: successor, exact: true })).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(updated);
    await expect(equipment.getByRole("heading", { name: successor, exact: true })).toBeVisible();
    await equipment.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page).toHaveURL(hub);
    await expect(creation).toBeHidden();
    await expect(equipment).toBeHidden();
    if (origin === "equipment list") expect(documentNavigations).toEqual([]);
  });
}

test("equipment tabs survive refresh and Back without adding record history entries", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment" });
  const hub = page.url();
  const item = page.getByRole("link", { name: /^Yard lamp/ });
  await item.click();
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  const overview = record.getByRole("tab", { name: "Overview", exact: true });
  const maintenance = record.getByRole("tab", { name: "Maintenance", exact: true });
  const documents = record.getByRole("tab", { name: "Documents", exact: true });
  await expect(overview).toHaveAttribute("aria-selected", "true");
  const detailUrl = page.url();
  const historyLength = await page.evaluate(() => history.length);
  await overview.focus();
  await overview.press("ArrowRight");
  await expect(maintenance).toBeFocused();
  await maintenance.press("ArrowRight");
  await expect(documents).toBeFocused();
  await expect(documents).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(`${detailUrl}?tab=documents`);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await page.goBack();
  await expect(page).toHaveURL(hub);
  await expect(record).toBeHidden();
  await page.goForward();
  await expect(documents).toHaveAttribute("aria-selected", "true");
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(hub);
  await expect(item).toBeFocused();

  await page.getByRole("link", { name: /^Eave spot/ }).click();
  await expect(overview).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL((url) => !url.searchParams.has("tab"));
  await page.goto(`${detailUrl}?tab=documents`);
  await expect(documents).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(documents).toHaveAttribute("aria-selected", "true");
  await page.goto(`${detailUrl}?tab=invalid`);
  await expect(overview).toHaveAttribute("aria-selected", "true");
});
