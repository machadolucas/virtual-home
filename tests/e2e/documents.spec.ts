import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { syntheticPdf } from "../helpers/pdf";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("fill a saved model without copying a serial or losing the selected room", async ({ page }, info) => {
  page.setDefaultTimeout(10_000);
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const suffix = Date.now();
  const code = `C-${suffix}`, model = "DX 125-E", source = `Old extractor ${suffix}`, title = `New fan ${suffix}`;
  const form = page.getByRole("dialog", { name: /^New equipment/ });
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  const name = form.getByRole("textbox", { name: /^Name/ }).first();
  const manufacturer = form.getByRole("textbox", { name: "Manufacturer", exact: true });
  const modelInput = form.getByRole("textbox", { name: "Model", exact: true });
  const serial = form.getByRole("textbox", { name: "Serial number", exact: true });
  const product = form.getByRole("textbox", { name: "Product code", exact: true });
  const details = form.locator("summary").filter({ hasText: "Additional details" });
  const add = form.getByRole("button", { name: "Add the equipment", exact: true });
  await name.fill(source);
  await details.click();
  await manufacturer.fill("Fixture maker");
  await modelInput.fill(model);
  await serial.fill(`SN-${suffix}`);
  await product.fill(code);
  await add.click();
  await expect(unit.getByRole("heading", { name: source, exact: true })).toBeVisible();

  const data = await (await page.request.get("/api/search", { params: { q: "Room A", kind: "rooms" } })).json() as
    { groups: { hits: { id: string; label: string }[] }[] };
  const room = data.groups.flatMap(group => group.hits).find(hit => hit.label === "Room A")!;
  await page.goto(`/equipment/new?location=${encodeURIComponent(room.id)}`);
  await name.fill(title);
  const picker = form.getByRole("combobox", { name: "Use a saved model", exact: true });
  const choose = async () => {
    await picker.click();
    await page.getByRole("searchbox", { name: "Search options", exact: true }).fill(`${code} maker`);
    const match = page.getByRole("option", { name: new RegExp(code) });
    await expect(match).toContainText(model);
    await expect(match).not.toContainText("SN-");
    await match.click();
  };
  await choose();
  await form.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(picker).not.toContainText(code);
  await choose();
  await expect(form.getByRole("combobox", { name: "Location" })).toContainText("Room A");
  await expect(name).toHaveValue(title);
  expect(await picker.locator("span").first().evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await info.attach("saved-model", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await form.getByRole("button", { name: "Edit model" }).click();
  await expect(manufacturer).toBeFocused();
  await expect(manufacturer).toHaveValue("Fixture maker");
  await expect(product).toHaveValue(code);
  await expect(modelInput).toHaveValue(model);
  await expect(serial).toHaveValue("");
  await serial.fill("NEW");
  await modelInput.fill(model + " B");
  await expect(picker).toHaveCount(0);
  await details.click();
  const posts: string[] = [];
  await page.route("**/*", async route => {
    const request = route.request();
    const body = request.postData();
    if (!request.headers()["next-action"] || !body?.includes(code)) return route.continue();
    posts.push(body);
    if (posts.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await add.click();
  await form.getByRole("button", { name: "Confirm equipment save" }).click();
  await expect(unit.getByRole("heading", { name: title, exact: true })).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[0]).toBe(posts[1]);
  expect(posts[0]).toContain(model + " B");
  expect(posts[0]).toContain(room.id);
  expect(posts[0]).not.toContain(`SN-${suffix}`);
  const result = await page.request.get("/api/search", { params: { q: title, kind: "equipment" } });
  expect((await result.json()).groups[0].hits).toHaveLength(1);
});

test("keep fixed reminder choices while checking equipment, editing and confirming a lost reply", async ({ page }, info) => {
  page.setDefaultTimeout(10_000);
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals&q=Indexed" });
  await page.getByRole("link", { name: /Indexed care guide\.pdf/ }).click();
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const toggle = file.getByText("Link to equipment or project", { exact: true });
  if (!await toggle.evaluate(summary => summary.closest("details")?.open)) await toggle.press("Enter");
  await file.getByRole("button", { name: "Add new equipment", exact: true }).click();
  const create = file.getByRole("form", { name: "New equipment for this file" });
  const name = `Test fan ${info.project.name} ${Date.now()}`;
  await create.getByLabel(/^Equipment name/).fill(name);
  await create.getByRole("button", { name: "Add equipment and link file" }).click();
  await file.getByRole("region", { name: "Linked records" }).getByRole("link", { name, exact: true }).click();
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  const maintenance = unit.getByRole("tab", { name: "Maintenance", exact: true });
  await maintenance.click();
  await unit.getByRole("button", { name: "Review manual suggestions (3)" }).click();
  const summary = unit.locator("[data-manual-care] > summary");
  await expect(summary).toBeFocused();
  await expect(unit.getByRole("button", { name: "Choose reminders" })).toBeVisible();
  await unit.getByRole("button", { name: "Choose reminders" }).click();
  const draft = unit.getByRole("form", { name: "Reminders from manuals" });
  const all = draft.getByRole("button", { name: "Select all 2 fixed intervals", exact: true });
  const selected = draft.getByRole("button", { pressed: true });
  await expect(selected).toHaveCount(0);
  await expect(draft.getByText("Inspect the vent", { exact: true })).toHaveCount(0);
  await all.click();
  await expect(selected).toHaveCount(2);
  await draft.getByRole("button", { name: "Clear 2 fixed intervals", exact: true }).click();
  await expect(selected).toHaveCount(0);
  await all.click();
  await expect(draft.getByRole("checkbox", { name: /whole household/ })).not.toBeChecked();
  await maintenance.click();
  const resume = unit.getByRole("button", { name: "Resume reminder draft" });
  await expect(resume).toBeVisible();
  await unit.getByRole("button", { name: "Edit details", exact: true }).click();
  await unit.getByRole("textbox", { name: /^Name/ }).fill(name + " East");
  await unit.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(unit.getByRole("heading", { name: name + " East", exact: true })).toBeVisible();
  await expect(unit.getByText("Draft", { exact: true })).toBeVisible();
  await resume.click();
  await expect(summary).toBeFocused();
  await expect(selected).toHaveCount(2);
  await info.attach("manual-reminders", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  const posts: string[] = [];
  await page.route("**/*", async route => {
    const request = route.request();
    const body = request.postData();
    if (!request.headers()["next-action"] || !body?.includes('"choices"')) return route.continue();
    posts.push(body);
    if (posts.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await draft.getByRole("button", { name: "Start 2 schedules" }).click();
  await expect(draft.getByRole("alert")).toContainText("No confirmation came back");
  await maintenance.click();
  await resume.click();
  await expect(selected.first()).toBeDisabled();
  await draft.getByRole("button", { name: "Confirm saved schedules" }).click();
  await expect(unit.getByRole("link", { name: /^Existing schedule/ })).toHaveCount(2);
  await expect(unit.getByText("Draft", { exact: true })).toHaveCount(0);
  expect(posts).toHaveLength(2);
  expect(posts[0]).toBe(posts[1]);
});

test("a phrase inside a manual opens its matching page from Documents and the house search", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents?category=manuals" });
  const phrase = "Reseat the amber indicator";
  const search = page.getByRole("textbox", { name: "Search documents", exact: true });
  const rootTime = await page.evaluate(() => performance.timeOrigin);
  await search.fill(phrase);
  await search.press("Enter");
  const match = page.getByRole("link", { name: /Indicator reference\.pdf.*Match on page 2/ });
  await expect(match).toBeVisible();
  await expect(match.locator('canvas[aria-label="PDF page 2"]')).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(rootTime);
  const origin = page.url();
  await match.click();
  const record = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(record.getByLabel("PDF page 2")).toBeVisible();
  await expect(record.getByText("Page 2 / 3", { exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Back to document results", exact: true }).press("Enter");
  await expect(page).toHaveURL(origin);
  await expect(match).toBeFocused();
  await expect(search).toHaveValue(phrase);

  await page.getByRole("combobox", { name: "Search the house", exact: true }).fill(phrase);
  const hit = page.getByRole("option", { name: /Indicator reference\.pdf/ });
  await expect(hit).toContainText("PDF · Page 2");
  await hit.click();
  await expect(record.getByText("Page 2 / 3", { exact: true })).toBeVisible();
});

test("a slow document search preserves the next phrase and input focus", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "lucas", { next: "/documents?category=manuals" });
  const search = page.getByRole("textbox", { name: "Search documents", exact: true });
  const firstSearch = "amber indicator";
  const secondSearch = "missing fixture phrase";
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url => url.pathname === "/documents" && url.searchParams.get("q") === firstSearch, async route => {
    started.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await search.fill(firstSearch);
    await search.press("Enter");
    await started.promise;
    await search.fill(secondSearch);
  } finally { release.resolve(); }
  await expect(page.getByRole("link", { name: /Indicator reference\.pdf.*Match on page 2/ })).toBeVisible();
  await expect(search).toHaveValue(secondSearch);
  await expect(search).toBeFocused();
  await search.press("Enter");
  await expect(page.getByRole("heading", { name: "No matching manuals" })).toBeVisible();
  await page.goBack();
  await expect(search).toHaveValue(firstSearch);
});

async function chooseServiceEquipment(page: Page) {
  const picker = page.getByRole("combobox", { name: /^Equipment, booking or completed work/ });
  await picker.focus();
  await picker.press("Enter");
  const search = page.getByRole("searchbox", { name: "Search options", exact: true });
  await search.fill("Yard lamp");
  await expect(page.getByRole("option", { name: /^Yard lamp Equipment\b/ })).toBeVisible();
  await search.press("Enter");
  await expect(page.getByRole("list", { name: "Linked records" })).toContainText("Yard lamp");
}

test("PDF documents stay inline with page search, zoom and fullscreen", async ({page}) => {
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/documents"});
  await page.getByLabel("Choose document",{exact:true}).setInputFiles({name:"Synthetic manual.pdf",mimeType:"application/pdf",buffer:syntheticPdf()});
  await expect(page).toHaveURL(/\/documents\/.+/);
  const record=page.getByRole("dialog",{name:"Document",exact:true});
  const canvas = record.getByLabel("PDF page 1");
  await expect(canvas).toBeVisible();
  await expect(record.getByText("Page 1 / 2",{exact:true})).toBeVisible();
  await record.getByRole("button",{name:"Next",exact:true}).click();
  await expect(record.getByLabel("PDF page 2")).toBeVisible();
  const find = record.getByRole("button", { name: "Find", exact: true });
  const input = record.getByLabel("Find text in PDF");
  await expect(input).toBeHidden();
  await find.press("Enter");
  await expect(input).toBeFocused();
  await input.fill("equipment");
  await record.getByRole("button",{name:"Find next",exact:true}).click();
  await expect(record.getByText("Found on page 1")).toBeVisible();
  const options = record.getByRole("button", { name: "View options", exact: true });
  await expect(record.getByRole("button", { name: "Zoom in", exact: true })).toBeHidden();
  await options.press("Enter");
  await expect(input).toBeHidden();
  await record.getByRole("button",{name:"Zoom in",exact:true}).click();
  await record.getByRole("button",{name:"Fullscreen",exact:true}).click();
  await expect(record.getByRole("button",{name:"Exit fullscreen",exact:true})).toBeVisible();
  await record.getByRole("button",{name:"Exit fullscreen",exact:true}).click();
  await find.press("Enter");
  await expect(input).toHaveValue("equipment");
  await find.press("Enter");
  await record.getByRole("button",{name:"Edit document details",exact:true}).click();
  await record.getByLabel("Title",{exact:true}).fill("Synthetic searchable manual");
  await record.getByRole("button",{name:"Save changes",exact:true}).click();
  await expect(record.getByRole("heading",{name:"Synthetic searchable manual",exact:true})).toBeVisible();
  const manual = new URL(page.url()).pathname;
  await page.goto(`${manual}?page=2`);
  await expect(record.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(record.getByText("Page 1 / 2", { exact: true })).toBeVisible();
  await page.goto(`${manual}?page=12`);
  await expect(record.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  await expect(record.getByText("The reference points to page 12. This file has 2 pages.")).toBeVisible();
  await page.goto(`${manual}?page=2&page=1`);
  await expect(record.getByText("Page 1 / 2", { exact: true })).toBeVisible();
  await record.getByRole("link", { name: "Document library", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/documents$/);
});

test("the documents library unloads offscreen PDF thumbnails and recreates them on return", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const prefix = `Viewport manual ${Date.now()}`;
  // Populate more than one desktop viewport even at the compact library row height.
  for (let index = 1; index <= 18; index++) {
    const response = await page.request.post("/api/upload", {
      multipart: {
        file: { name: `${prefix} ${index}.pdf`, mimeType: "application/pdf", buffer: syntheticPdf([`${prefix} ${index}`]) },
      },
    });
    expect(response.ok()).toBe(true);
  }
  let workers = 0, peak = 0;
  page.on("worker", worker => {
    if (!worker.url().includes("/api/pdf-worker")) return;
    peak = Math.max(peak, ++workers);
    worker.once("close", () => { workers--; });
  });
  await page.goto(`/documents?q=${encodeURIComponent(prefix)}`);
  const top = page.getByRole("link", { name: `${prefix} 18.pdf PDF`, exact: true });
  const bottom = page.getByRole("link", { name: `${prefix} 1.pdf PDF`, exact: true });
  const topCanvas = top.locator("canvas");
  const bottomCanvas = bottom.locator("canvas");
  await top.scrollIntoViewIfNeeded();
  await expect(topCanvas).toHaveAttribute("width", /^\d+$/);
  await expect(top.locator(".textLayer")).toHaveCount(0);
  await bottom.scrollIntoViewIfNeeded();
  await expect(bottomCanvas).toHaveAttribute("width", /^\d+$/);
  await expect(topCanvas).toHaveCount(0);
  await top.scrollIntoViewIfNeeded();
  await expect(topCanvas).toHaveAttribute("width", /^\d+$/);
  await expect(bottomCanvas).toHaveCount(0);
  await expect(topCanvas).toBeVisible();
  await expect.poll(() => workers).toBe(0);
  expect(peak).toBeGreaterThan(0);
  expect(peak).toBeLessThanOrEqual(2);
});

test("equipment documents link back to a fileless service record", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const documentNumber = `Service note ${Date.now()}`;
  const note = "Checked the fixture and recorded the result without an attachment.";
  await page.getByRole("button", { name: "New service record", exact: true }).press("Enter");
  await expect(page.getByRole("combobox", { name: /^Equipment, booking or completed work/ })).toBeFocused();
  await expect(page.getByRole("button", { name: "Upload document", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Attach file", exact: true })).toBeVisible();
  await expect(page.getByLabel("Amount", { exact: true })).toBeHidden();
  await page.getByLabel("Record type", { exact: true }).selectOption("report");
  await page.getByRole("button", { name: "Save service record", exact: true }).click();
  await expect(page.getByRole("combobox", { name: /^Equipment, booking or completed work/ })).toBeFocused();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Choose equipment, a booking or completed work");
  await page.getByLabel("Document number", { exact: true }).fill(documentNumber);
  await chooseServiceEquipment(page);
  await page.getByLabel("Notes", { exact: true }).fill(note);
  await page.getByRole("button", { name: "Save service record", exact: true }).click();
  const service = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(service.getByRole("heading", { name: documentNumber, exact: true })).toBeVisible();
  const serviceUrl = page.url();

  await service.getByRole("link", { name: "Yard lamp", exact: true }).click();
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await equipment.getByRole("tab", { name: "Documents", exact: true }).click();
  await equipment.getByRole("link", { name: documentNumber, exact: true }).click();
  await expect(page).toHaveURL(serviceUrl);
  await expect(service.getByText(note, { exact: true })).toBeVisible();
});

test("reuse a saved file and add its issuer without leaving the service record", async ({ page }, info) => {
  page.setDefaultTimeout(10_000);
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const stamp = `${info.project.name}-${Date.now()}`;
  const name = `Invoice proof ${stamp}.pdf`;
  const issuer = `Service desk ${stamp}`;
  const number = `Desk-${stamp}`;
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({
    name, mimeType: "application/pdf", buffer: syntheticPdf([name]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await reader.getByText("Link to equipment or project", { exact: true }).press("Enter");
  await reader.getByRole("combobox", { name: "Equipment or project", exact: true }).click();
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await reader.getByRole("button", { name: "Link file", exact: true }).press("Enter");
  await expect(reader.getByRole("region", { name: "Linked records" }).getByRole("link", { name: "Yard lamp" })).toBeVisible();
  await page.goto("/documents");
  let uploads = 0;
  await page.route("**/api/upload", route => { uploads++; return route.abort(); });
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  await page.getByLabel("Document number", { exact: true }).fill(number);
  const files = page.getByRole("group", { name: "Service document file", exact: true });
  const saved = files.getByRole("button", { name: "Choose a saved file", exact: true });
  const search = files.getByRole("searchbox", { name: "Search reference files" });
  const choose = files.getByRole("list", { name: "Matching reference files" }).getByRole("button").filter({ hasText: stamp });
  const links = page.getByRole("list", { name: "Linked records", exact: true });
  await saved.click();
  await search.fill(stamp);
  await search.press("Enter");
  await expect(choose).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Choose equipment" })).toHaveCount(0);
  await choose.click();
  await page.getByRole("button", { name: "Use this equipment" }).click();
  await expect(links).toContainText("Yard lamp");
  await files.getByRole("button", { name: "Remove file link" }).click();
  await expect(links).toHaveCount(0);
  await chooseServiceEquipment(page);
  await saved.click();
  await search.fill(stamp);
  await choose.click();
  await files.getByRole("button", { name: "Remove file link" }).click();
  await expect(links).toContainText("Yard lamp");
  await saved.click();
  await search.fill(stamp);
  await choose.click();
  await expect(files.getByRole("status")).toContainText(stamp);
  await page.getByText("More details", { exact: true }).click();
  await page.getByLabel("Amount", { exact: true }).fill("40,50");
  await page.getByRole("button", { name: "Add provider", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add provider", exact: true });
  await add.getByRole("textbox", { name: /^Name/ }).fill(issuer);
  await add.getByRole("button", { name: "Save provider" }).press("Enter");
  await expect(add).toBeHidden();
  await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toContainText(issuer);
  await expect(page.getByLabel("Document number", { exact: true })).toHaveValue(number);
  await files.scrollIntoViewIfNeeded();
  await info.attach("saved-service-file", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await page.getByRole("button", { name: "Save service record", exact: true }).click();
  await expect(reader.getByRole("heading", { name: number, exact: true })).toBeVisible();
  await expect(reader.getByRole("link", { name: issuer, exact: true })).toBeVisible();
  await expect(reader.getByText("40.50 EUR", { exact: true })).toBeVisible();
  await expect(reader.getByText("Page 1 / 1", { exact: true })).toBeVisible();
  await reader.getByRole("button", { name: "Edit service record", exact: true }).click();
  await expect(files.getByRole("status")).toContainText(stamp);
  await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toContainText(issuer);
  expect(uploads).toBe(0);
});

test("a service record waits for its attached file before saving", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const filename = `Upload in progress ${Date.now()}.pdf`;
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  const number = page.getByLabel("Document number", { exact: true });
  await chooseServiceEquipment(page);
  const save = page.getByRole("button", { name: "Save service record", exact: true });

  const upload = Promise.withResolvers<void>();
  await page.route("**/api/upload", async (route) => {
    await upload.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await page.getByLabel("Choose service document file", { exact: true }).setInputFiles({
      name: filename,
      mimeType: "application/pdf",
      buffer: syntheticPdf([filename]),
    });
    await expect(page.getByText("Uploading file. You can save when it finishes.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Choose a saved file" })).toBeDisabled();
    await expect(save).toBeDisabled();
    await number.press("Enter");
    await expect(page).toHaveURL(/\/documents$/);
  } finally {
    upload.resolve();
  }
  await expect(page.getByText("File attached", { exact: true })).toBeVisible();
  await save.click();
  const service = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(service.getByRole("heading", { name: "Invoice · Yard lamp", exact: true })).toBeVisible();
  await expect(service.getByText("Page 1 / 1", { exact: true })).toBeVisible();
  const servicePath = new URL(page.url()).pathname;
  await page.goto(`/documents?category=service&q=${encodeURIComponent(filename)}`);
  const libraryRow = page.getByRole("link", { name: /^Invoice · Yard lamp/ });
  await expect(libraryRow).toHaveAttribute("href", servicePath);
});

test("a household invoice confirms a lost reply once and returns to the saved details after editing", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents" });
  const number = `Fixture invoice ${Date.now()}`;
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  await page.getByLabel("Document number", { exact: true }).fill(number);
  await chooseServiceEquipment(page);
  const more = page.getByText("More details", { exact: true });
  await more.press("Enter");
  const amount = page.getByLabel("Amount", { exact: true });
  await amount.fill("invalid");
  const save = page.getByRole("button", { name: "Save service record", exact: true });
  await more.press("Enter");
  await save.click();
  await expect(amount).toBeFocused();
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await amount.fill("27,45");
  await page.getByLabel("Currency", { exact: true }).fill("USD");
  await page.getByLabel("Issued on", { exact: true }).fill("2026-03-15");
  await more.press("Enter");

  const posts: string[] = [];
  await page.route(url => url.pathname === "/documents", async route => {
    const req = route.request();
    if (req.method() !== "POST" || !req.headers()["next-action"]) return route.continue();
    posts.push(req.postData() ?? "");
    if (posts.length !== 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort();
  });
  await save.click();
  const confirm = page.getByRole("button", { name: "Confirm previous save", exact: true });
  await expect(confirm).toBeVisible();
  await expect(page.getByLabel("Document number", { exact: true })).toBeDisabled();
  const observer = await page.context().newPage();
  try {
    await observer.goto(`/documents?q=${encodeURIComponent(number)}`);
    const match = observer.getByRole("link", { name: new RegExp(`^${number}`) });
    await expect(match).toHaveCount(1);
    const href = await match.getAttribute("href");
    await confirm.click();
    await expect(page).toHaveURL(url => url.pathname === href);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toBe(posts[0]);
    await observer.reload();
    await expect(match).toHaveCount(1);
  } finally { await observer.close(); }

  const record = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(record.getByText("27.45 USD", { exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Edit service record", exact: true }).click();
  await expect(record.getByLabel("Amount", { exact: true })).toHaveValue("27.45");
  await record.getByLabel("Notes", { exact: true }).fill("Filed the fixture invoice.");
  await page.route("**/api/upload", route => route.fulfill({ status: 413, json: { error: "file_too_large" } }), { times: 1 });
  await record.getByLabel("Choose service document file", { exact: true }).setInputFiles({
    name: "Rejected.pdf", mimeType: "application/pdf", buffer: syntheticPdf(["Rejected service invoice"]),
  });
  const failure = page.locator(".vh-toast-stack li").filter({ hasText: "The file was not stored" });
  await expect(failure).toBeVisible();
  await failure.locator('button[aria-label="Dismiss"]').click();
  await expect(failure).toHaveCount(0);
  await expect(record.getByLabel("Notes", { exact: true })).toHaveValue("Filed the fixture invoice.");
  await record.getByText("More details", { exact: true }).press("Enter");
  await record.getByRole("button", { name: "Save service record", exact: true }).click();
  await expect(record.getByRole("button", { name: "Edit service record", exact: true })).toBeVisible();
  await expect(record.getByText("Filed the fixture invoice.", { exact: true })).toBeVisible();
  await expect(record.getByText("27.45 USD", { exact: true })).toBeVisible();
  await expect(record.getByText("2026-03-15", { exact: true })).toBeVisible();
  await expect(record.getByRole("link", { name: "Yard lamp", exact: true })).toBeVisible();
});

test("record documents retain drafts through close and browser history", async ({page})=>{
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/documents"});
  await page.getByLabel("Choose document",{exact:true}).setInputFiles({name:"Guard manual.pdf",mimeType:"application/pdf",buffer:syntheticPdf(["Unsaved guard fixture"])});
  await expect(page).toHaveURL(/\/documents\/.+/);
  const href=page.url();
  const record=page.getByRole("dialog",{name:"Document",exact:true});
  await record.getByRole("button",{name:"Edit document details",exact:true}).click();
  await record.getByLabel("Title",{exact:true}).fill("Still editing");
  await expect(page.locator(".record-content canvas")).toHaveCount(1);
  await record.getByRole("button",{name:"Close",exact:true}).click();
  await expect(record).toBeHidden();
  await expect(page.locator(".record-content canvas")).toHaveCount(0);
  await expect(page).toHaveURL(/\/documents$/);
  await page.goForward();
  await expect(page).toHaveURL(href);
  await expect(record.getByLabel("Title",{exact:true})).toHaveValue("Still editing");
  await record.getByRole("button",{name:"Save changes",exact:true}).click();
  await expect(record.getByRole("heading",{name:"Still editing",exact:true})).toBeVisible();
});

test("direct equipment editor opens over hub, closes with its draft and reopens",async({page})=>{
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/equipment/new"});
  const record=page.getByRole("dialog",{name:"New equipment",exact:true});
  const name=record.getByRole("textbox",{name:/^Name/}).first();
  await name.fill(`Guarded equipment ${Date.now()}`);
  await record.getByRole("button",{name:"Close",exact:true}).click();
  await expect(page).toHaveURL(/\/equipment$/);
  await expect(record).toBeHidden();
  await page.getByText("1 unsaved draft",{exact:true}).click();
  await page.getByRole("link",{name:"New equipment",exact:true}).click();
  await expect(name).toHaveValue(/Guarded equipment/);
  await record.getByRole("group",{name:"Equipment form actions"}).getByRole("button",{name:"Add the equipment",exact:true}).click();
  await expect(page).toHaveURL(/\/equipment\/(?!new)[^/]+$/);
  await expect(page.getByRole("dialog",{name:"Equipment",exact:true})).toBeVisible();
  const created=page.url();
  await page.goBack();
  await expect(page).toHaveURL(/\/equipment$/);
  await expect(record).toBeHidden();
  await expect(page.getByText("1 unsaved draft", { exact: true })).toHaveCount(0);
  await page.goForward();await expect(page).toHaveURL(created);
  await page.reload();
  await expect(page.getByRole("dialog",{name:"Equipment",exact:true})).toBeVisible();
  await page.getByRole("dialog",{name:"Equipment",exact:true}).getByRole("button",{name:"Close",exact:true}).click();
  await expect(page).toHaveURL(/\/equipment$/);
  await page.getByRole("link", { name: "Add equipment", exact: true }).click();
  await expect(name).toHaveValue("");
});

test("phone sheets retain unfinished route text and release focus on close",async({page,isMobile})=>{
  test.skip(!isMobile,"Phone sheet behavior.");
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/house"});
  await expect(page.getByTestId("vh-phone-workspace")).toBeVisible();
  await page.getByRole("button",{name:"Browse / Add",exact:true}).click();
  const details=page.getByRole("dialog",{name:"Browse and add",exact:true});
  await details.getByRole("button",{name:"Add",exact:true}).click();
  await details.getByRole("button",{name:"Pipe, duct or cable",exact:true}).click();
  await details.getByRole("button",{name:"New route",exact:true}).click();
  await expect(details.getByRole("button", { name: "Add endpoint", exact: true })).toBeVisible();
  await expect(details.getByRole("form", { name: "New endpoint" })).toHaveCount(0);
  const name=details.getByRole("textbox",{name:"Name",exact:true});
  await name.fill("Unfinished pipe name");
  await details.getByRole("button",{name:"Close",exact:true}).click();
  await expect(details).toBeHidden();
  await expect(page.getByRole("button",{name:"Browse / Add",exact:true})).toBeFocused();
  await page.getByRole("button",{name:"View",exact:true}).click();
  const view=page.getByRole("dialog",{name:"View settings",exact:true});
  await expect(view).toBeVisible();
  await view.getByRole("button",{name:"Close",exact:true}).click();
  await page.getByRole("button",{name:"Browse / Add",exact:true}).click();
  await expect(details.getByRole("textbox",{name:"Name",exact:true})).toHaveValue("Unfinished pipe name");
  await details.getByRole("button",{name:"Close",exact:true}).click();
});

test("members can find an equipment manual by the unit name and keep the Manuals view on Close", async ({ page, browser }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const suffix = Date.now();
  const appliance = `Synthetic dehumidifier ${suffix}`;
  const filename = `instructions-${suffix}.pdf`;
  const title = `Operation guide ${suffix}`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(appliance);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await equipment.getByRole("tab", { name: "Documents", exact: true }).click();
  const picker = equipment.getByLabel("Choose a manual, nameplate photo or other document", { exact: true });
  const fileType = equipment.getByRole("combobox", { name: "File type", exact: true });
  await expect(fileType).toHaveText("Document");
  const unrelated = `Receipt for ${appliance}.pdf`;
  await picker.setInputFiles({
    name: unrelated, mimeType: "application/pdf", buffer: syntheticPdf([`Purchase record ${suffix}`]),
  });
  const receipt = equipment.getByRole("listitem").filter({ hasText: unrelated });
  await expect(receipt.getByText("Document", { exact: true })).toBeVisible();
  await fileType.click();
  await page.getByRole("option", { name: "Manual", exact: true }).click();
  await expect(equipment.getByRole("button", { name: "Add manual", exact: true })).toBeVisible();
  await picker.setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([`A generic troubleshooting reference ${suffix}.`]),
  });
  const manual = equipment.getByRole("link", { name: filename, exact: true });
  await expect(manual).toBeVisible();
  await expect(equipment.getByRole("tab", { name: "Documents", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "documents");
  await manual.click();
  const record = page.getByRole("dialog", { name: "Document", exact: true });
  await record.getByRole("button", { name: "Edit document details", exact: true }).click();
  await record.getByLabel("Title", { exact: true }).fill(title);
  await record.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(record.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const documentPath = new URL(page.url()).pathname;
  const documentId = documentPath.split("/").at(-1);

  await page.goto("/documents");
  const categories = page.getByRole("navigation", { name: "Document categories" });
  await categories.getByRole("link", { name: "Manuals", exact: true }).click();
  await expect(categories.getByRole("link", { name: "Manuals", exact: true })).toHaveAttribute("aria-current", "page");
  const search = page.getByRole("textbox", { name: "Search documents", exact: true });
  await search.fill(appliance);
  await search.press("Enter");
  await expect(page).toHaveURL((url) => url.searchParams.get("category") === "manuals" && url.searchParams.get("q") === appliance);
  const row = page.getByRole("link", { name: new RegExp(`^${title}`) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Manual");
  await expect(row).toContainText(`Equipment: ${appliance}`);
  await expect(page.getByRole("link", { name: new RegExp(`^Receipt for ${appliance}`) })).toHaveCount(0);

  const origin = page.url();
  await row.click();
  await expect(record.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(origin);
  await expect(search).toHaveValue(appliance);
  const mixed = `manual dehumidifier guide ${suffix}`;
  await search.fill(mixed);
  await search.press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("q") === mixed);
  await expect(row).toHaveCount(1);
  await search.fill(filename);
  await search.press("Enter");
  await expect(row).toBeVisible();

  await search.fill("No fixture manual matches this phrase");
  await search.press("Enter");
  await expect(page.getByRole("heading", { name: "No matching manuals", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Clear search", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(categories.getByRole("link", { name: "Manuals", exact: true })).toHaveAttribute("aria-current", "page");

  const global = page.getByRole("combobox", { name: "Search the house", exact: true });
  await global.fill(mixed);
  const documents = page.getByRole("group", { name: /^Documents/ });
  const foundDocument = documents.getByRole("option", { name: new RegExp(`^${title}`) });
  await expect(foundDocument).toHaveCount(1);
  await expect(foundDocument).toContainText(`PDF · ${appliance}`);
  await foundDocument.click();
  await expect(page).toHaveURL(url => url.pathname === documentPath && !url.searchParams.has("find"));
  await expect(record.getByRole("heading", { name: title, exact: true })).toBeVisible();

  const guest = await browser.newContext({ baseURL: new URL(origin).origin });
  try {
    expect((await guest.request.get(`/api/search?q=${encodeURIComponent(appliance)}`)).status()).toBe(401);
    expect((await guest.request.get(`/api/attachments/${documentId}`)).status()).toBe(401);
  } finally {
    await guest.close();
  }
});

test("uploading in Manuals reuses the original file and links it to equipment by name", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents" });
  const filename = `Fan instructions ${Date.now()}.pdf`;
  const upload = { name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename]) };
  const record = page.getByRole("dialog", { name: "Document", exact: true });
  const categories = page.getByRole("navigation", { name: "Document categories" });
  await page.getByLabel("Choose document", { exact: true }).setInputFiles(upload);
  await expect(record.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  const fileUrl = page.url();
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await categories.getByRole("link", { name: "Manuals", exact: true }).click();
  const manualRow = page.getByRole("link", { name: new RegExp(`^${filename}`) });
  await expect(page.getByRole("button", { name: "Upload manual", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "New service record", exact: true })).toHaveCount(0);
  await categories.getByRole("link", { name: "Manuals", exact: true }).press("Tab");
  const serviceCategory = categories.getByRole("link", { name: "Service records", exact: true });
  await expect(serviceCategory).toBeFocused();
  await serviceCategory.press("Tab");
  await expect(page.getByRole("button", { name: "Upload manual", exact: true })).toBeFocused();
  await expect(manualRow).toHaveCount(0);

  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({ ...upload, name: "Second copy.pdf" });
  await expect(page).toHaveURL(fileUrl);
  await expect(record.getByRole("heading", { name: filename, exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(categories.getByRole("link", { name: "Manuals", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(manualRow).toHaveCount(1);
  await expect(manualRow).toContainText("Manual");

  await manualRow.click();
  await expect(record.getByRole("combobox", { name: "Equipment or project", exact: true })).toBeVisible();
  await record.getByRole("combobox", { name: "Equipment or project", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search options", exact: true }).fill("Yard lamp");
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await expect(record.getByRole("combobox", { name: "File type", exact: true })).toHaveText("Manual");
  await record.getByRole("combobox", { name: "File type", exact: true }).click();
  await page.getByRole("option", { name: "Document", exact: true }).click();
  await record.getByRole("button", { name: "Link file", exact: true }).click();
  const linked = record.getByRole("listitem").filter({ hasText: "Yard lamp" });
  const linkedType = linked.getByRole("combobox", { name: "File type for Yard lamp", exact: true });
  await expect(linkedType).toHaveText("Document");
  await expect(record.getByRole("combobox", { name: "Equipment or project", exact: true })).toBeHidden();
  await expect(record.getByText("Link to equipment or project", { exact: true })).toBeFocused();
  await expect(record.getByRole("button", { name: "Create instructions from this page" })).toBeVisible();
  await expect(record.getByRole("link", { name: "Schedule maintenance from this page" })).toBeVisible();
  await expect(record.getByLabel("PDF page 1", { exact: true })).toBeInViewport({ ratio: 0.15 });
  await record.getByRole("button", { name: "Edit document details", exact: true }).click();
  const draftTitle = record.getByLabel("Title", { exact: true });
  await draftTitle.fill(filename);
  await linkedType.click();
  await page.getByRole("option", { name: "Manual", exact: true }).click();
  await expect(linkedType).toHaveText("Manual");
  await expect(linked).toHaveCount(1);
  await expect(draftTitle).toHaveValue(filename);
  await record.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(draftTitle).toBeHidden();
  await linked.getByRole("link", { name: "Yard lamp", exact: true }).click();
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(equipment.getByRole("heading", { name: "Yard lamp", exact: true })).toBeVisible();
  const fileIdentity = JSON.stringify([new URL(page.url()).pathname.split("/").at(-1), new URL(fileUrl).pathname.split("/").at(-1)]);
  const overview = equipment.getByRole("tabpanel", { name: "Overview" });
  const shortcut = overview.getByRole("link", { name: filename, exact: true });
  // Only a sole manual appears as an individual shortcut. Another test can have filed one first.
  await expect(shortcut.or(overview.getByRole("button", { name: /^View manuals/ }))).toBeVisible();
  if (await shortcut.isVisible()) await expect(shortcut).toHaveAttribute("data-equipment-file", fileIdentity);
  await equipment.getByRole("tab", { name: "Documents", exact: true }).click();
  const attached = equipment.getByRole("listitem").filter({ hasText: filename });
  await expect(attached.getByText("Manual", { exact: true })).toBeVisible();
  const manual = attached.getByRole("link", { name: filename, exact: true });
  const equipmentTab = page.url();
  await manual.press("Enter");
  await expect(page).toHaveURL(url => url.pathname === new URL(fileUrl).pathname);
  await record.getByRole("button", { name: "Back to equipment", exact: true }).press("Enter");
  await expect(page).toHaveURL(equipmentTab);
  await expect(equipment.getByRole("tab", { name: "Documents", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(manual).toBeFocused();
  await expect(page.locator('[role="dialog"][data-state="closed"]')).toHaveCount(0);
  await expect(manual).toBeFocused();
  await expect(manual).toHaveAttribute("data-equipment-file", fileIdentity);
  const firstLink = await manual.getAttribute("href");
  const opener = await manual.elementHandle();
  await page.goForward();
  await expect(record.getByRole("button", { name: "Back to equipment", exact: true })).toBeVisible();

  // Another filing changes the gallery. Re-linking this manual also replaces the old row.
  const other = await page.context().newPage();
  await other.goto(equipmentTab);
  const otherName = `Other guide ${Date.now()}.pdf`;
  await other.getByLabel("Choose a manual, nameplate photo or other document", { exact: true }).setInputFiles({
    name: otherName, mimeType: "application/pdf", buffer: syntheticPdf([otherName]),
  });
  await expect(other.getByRole("link", { name: otherName, exact: true })).toBeVisible();
  await other.close();
  page.once("dialog", dialog => dialog.accept());
  await linked.getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(linked).toHaveCount(0);
  const picker = record.getByRole("combobox", { name: "Equipment or project", exact: true });
  if (!await picker.isVisible()) await record.getByText("Link to equipment or project", { exact: true }).press("Enter");
  await picker.click();
  await page.getByRole("searchbox", { name: "Search options", exact: true }).fill("Yard lamp");
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await record.getByRole("button", { name: "Link file", exact: true }).click();
  await expect(linkedType).toHaveText("Manual");
  await record.getByRole("button", { name: "Back to equipment", exact: true }).press("Enter");
  await expect(page).toHaveURL(equipmentTab);
  await expect(equipment.getByRole("link", { name: otherName, exact: true })).toBeVisible();
  await expect.poll(() => opener!.evaluate(node => node.isConnected)).toBe(false);
  await expect(manual).not.toHaveAttribute("href", firstLink!);
  await expect(manual).toBeFocused();
});
