import { expect, test, webkit, type Page, type BrowserContextOptions } from "@playwright/test";
import { BROWSER_EXCLUDED, e2eBaseUrl, e2eBrowsers, login, nextClientIp } from "./fixtures";

const STATIC_ROUTES = [
  "/today", "/house", "/equipment", "/equipment/new", "/equipment/systems",
  "/projects", "/projects/new", "/plans", "/plans/new", "/procedures",
  "/supplies", "/supplies/new", "/supplies/shopping", "/history",
  "/providers", "/providers/new", "/documents", "/notifications", "/search",
  "/settings", "/settings/security", "/settings/household", "/settings/users",
  "/home-assistant", "/settings/home-assistant", "/settings/model", "/settings/system",
  "/settings/system/integrity", "/settings/ai-connections",
];
const DYNAMIC_ROUTE = /^\/(equipment|supplies|projects|plans|procedures|providers|documents|tasks)\/[0-9a-f-]{36}(?:[?#].*)?$/;

async function choose(page: Page, name: string | RegExp, label: string | RegExp) {
  await page.getByRole("combobox", { name }).click();
  await page.getByRole("option", { name: label, exact: typeof label === "string" }).click();
}
/**
 * `page.goto()` that tolerates losing a race to the app's own pending navigation.
 *
 * Record surfaces are intercepted routes, and several actions (recording a completion, following a
 * legacy `/history?completion=` link that the server redirects) end with the client router
 * committing a navigation to the record the user is already looking at. WebKit commits it
 * noticeably later than Chromium, so a `goto` issued right after can be "interrupted by another
 * navigation". Only that specific error is handled: wait for the app's navigation to finish, then
 * go where the test asked. Any other failure still throws.
 */
async function gotoSettled(page: Page, url: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await page.goto(url);
    } catch (error) {
      if (attempt >= 2 || !/is interrupted by another navigation/.test((error as Error).message)) throw error;
      await page.waitForLoadState("load");
    }
  }
}

async function open(page: Page, route: string) {
  const response = new URL(page.url()).pathname === route ? null : await gotoSettled(page, route);
  if (response) expect(response.status(), route).toBeLessThan(400);
  await expect(page.locator("main").first()).toBeVisible();
  if (route === "/house") await expect(page.getByRole("application", { name: "House 3D view" })).toBeVisible();
  else await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  // Capture settled client layouts and let initial link prefetches finish before replacing
  // the document; workflow interactions below use locator readiness instead.
  await page.waitForTimeout(300);
  await page.evaluate(() => { window.scrollTo(0, 0); document.querySelectorAll("main .overflow-y-auto").forEach(element => { element.scrollTop = 0; }); });
}

test("choose project equipment by room and keep its identity while searching", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const name = `Matching fan ${suffix}`;
  const project = `Fan servicing ${suffix}`;
  const references: string[] = [];
  for (const room of ["Room A", "Room B"]) {
    const response = await page.request.get("/api/search", { params: { q: room, kind: "rooms" } });
    const data = await response.json() as { groups: { hits: { id: string; label: string }[] }[] };
    const place = data.groups.flatMap(group => group.hits).find(hit => hit.label === room)!;
    await page.goto(`/equipment/new?location=${encodeURIComponent(place.id)}`);
    const form = page.getByRole("dialog", { name: /^New equipment from/ });
    await form.getByRole("textbox", { name: /^Name/ }).first().fill(name);
    await form.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
    const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
    await expect(unit.getByRole("heading", { name, exact: true })).toBeVisible();
    references.push(new URL(page.url()).pathname);
  }
  await page.goto("/projects/new");
  await page.getByLabel(/^Name/).fill(project);
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("heading", { name: project, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Link record", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search records", exact: true });
  await search.fill(`${name} Room`);
  const matches = page.getByRole("radiogroup", { name: "Matching records" });
  await expect(matches.getByRole("radio")).toHaveCount(2);
  const target = matches.getByRole("radio", { name: /Room B/ });
  await target.check();
  await info.attach("project-equipment", { body: await page.screenshot(), contentType: "image/png" });
  await search.fill("No such equipment fixture");
  await expect(page.getByText("No matching records", { exact: true })).toBeVisible();
  await search.press("Enter");
  await expect(search).toBeFocused();
  await expect(page.getByRole("status").filter({ hasText: `Selected ${name}` })).toContainText("Room B");
  const add = page.getByRole("button", { name: "Add link", exact: true });
  await add.click();
  await expect(add).toBeDisabled();
  const link = page.getByRole("link", { name, exact: true });
  await expect(link).toHaveAttribute("href", references[1]!);
  await expect(page.getByRole("listitem").filter({ has: link })).toContainText("Room B");
  await search.fill(name);
  await expect(target).toBeDisabled();
  await expect(matches.getByRole("radio", { name: /Room A/ })).toBeEnabled();
});

test("project links and booking changes work by named records, without copied IDs", async ({ page }, info) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(15000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas");
  const suffix = `${info.project.name} ${Date.now()}`;
  const provider = `Audit provider ${suffix}`, project = `Audit project ${suffix}`, task = `Audit inspection ${suffix}`, doc = `Audit invoice ${suffix}`;

  await open(page, "/providers/new");
  await page.getByLabel(/^Name/).fill(provider);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("heading", { name: provider, exact: true })).toBeVisible();

  await open(page, "/projects/new");
  await page.getByLabel(/^Name/).fill(project);
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("heading", { name: project, exact: true })).toBeVisible();
  const projectUrl = page.url();

  await open(page, "/plans/new");
  await page.getByLabel(/^What needs doing/).fill(task);
  await choose(page, /^What it is attached to/, /Yard lamp/);
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true }).locator('a[href^="/tasks/"]').first().click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  const taskUrl = page.url();

  await page.getByRole("button", { name: "Book a professional", exact: true }).click();
  await choose(page, /^Provider/, provider);
  const booking = page.getByRole("dialog", { name: "Book a professional", exact: true });
  await booking.getByRole("radio", { name: "Appointment agreed", exact: true }).check();
  await booking.getByLabel(/^Appointment date/).fill("2030-01-20");
  await booking.getByLabel("From (optional)", { exact: true }).fill("09:30");
  await booking.getByLabel("To (optional)", { exact: true }).fill("11:00");
  await booking.getByRole("button", { name: "Record appointment", exact: true }).click();
  await expect(page.getByRole("button", { name: "Change or cancel the booking" })).toBeVisible();
  await page.getByRole("button", { name: "Change or cancel the booking" }).click();
  await choose(page, /^Where this booking stands/, /^Rescheduled/);
  await page.getByRole("dialog").last().getByLabel("Date", { exact: true }).fill("2030-01-21");
  await page.getByRole("dialog").last().getByLabel("From", { exact: true }).fill("10:00");
  await page.getByRole("button", { name: "Save the booking", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.getByRole("button", { name: "Change or cancel the booking" }).click();
  await expect(page.getByRole("dialog").last().getByLabel("Date", { exact: true })).toHaveValue("2030-01-21");
  await expect(page.getByRole("dialog").last().getByLabel("From", { exact: true })).toHaveValue("10:00");
  await choose(page, /^Where this booking stands/, /^Cancelled/);
  await page.getByRole("button", { name: "Cancel the booking", exact: true }).click();
  await expect(page.getByRole("button", { name: "Book a professional", exact: true })).toBeVisible();

  // Paperwork may reference a current booking, never the cancelled visit.
  await page.getByRole("button", { name: "Book a professional", exact: true }).click();
  await choose(page, /^Provider/, provider);
  await booking.getByRole("radio", { name: "Appointment agreed", exact: true }).check();
  await booking.getByLabel(/^Appointment date/).fill("2030-01-22");
  await booking.getByRole("button", { name: "Record appointment", exact: true }).click();
  await expect(page.getByRole("button", { name: "Change or cancel the booking" })).toBeVisible();

  await page.getByRole("button", { name: "Complete…", exact: true }).click();
  await page.getByRole("button", { name: "Record completion", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Complete…", exact: true })).toHaveCount(0);

  await open(page, "/documents");
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  await page.getByLabel("Document number", { exact: true }).fill(doc);
  await choose(page, /^Equipment, booking or completed work/, /^Yard lamp Equipment\b/);
  await page.getByRole("combobox", { name: "Add another related record" }).click();
  const activeVisit = page.getByRole("option", { name: new RegExp(`^${task}.*22 Jan 2030.*Booking.*Yard lamp`) });
  await expect(activeVisit).toBeVisible();
  await expect(page.getByRole("option", { name: new RegExp(`^${task}.*cancelled`) })).toHaveCount(0);
  await activeVisit.click();
  await choose(page, "Add another related record", new RegExp(`^${task}.*Completed work.*Yard lamp`));
  await page.getByRole("button", { name: "Save service record", exact: true }).click();
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/);

  await gotoSettled(page, projectUrl);
  await page.getByRole("button", { name: "Link record", exact: true }).click();
  for (const [kind, query] of [["Task", task], ["Completed work", task], ["Service document", doc]]) {
    await choose(page, "What kind", kind!);
    await page.getByRole("searchbox", { name: "Search records", exact: true }).fill(query!);
    await page.getByRole("radio", { name: new RegExp(query!) }).check();
    await page.getByRole("button", { name: "Add link", exact: true }).click();
    await expect(page.getByRole("button", { name: "Add link", exact: true })).toBeDisabled();
  }
  await expect(page.getByRole("link", { name: task, exact: true }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: new RegExp(doc) })).toBeVisible();
  await page.getByRole("button", { name: "Done linking", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Timeline", exact: true })).toBeVisible();
  const projectRecord = page.getByRole("dialog", { name: "Project", exact: true });
  const timeline = projectRecord.locator("section").filter({ has: page.getByRole("heading", { name: "Timeline", exact: true }) });
  const completedLink = timeline.getByRole("link", { name: task, exact: true });
  await expect(timeline.getByText("Done", { exact: true })).toBeVisible();
  await expect(timeline).toContainText(/\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}/);
  const completedPath = await completedLink.getAttribute("href");
  expect(completedPath).toMatch(/^\/history\/completions\/[^/]+$/);
  await expect(projectRecord.getByRole("link", { name: new RegExp(`^${task} · .+ · Done$`) })).toHaveAttribute("href", completedPath!);
  await completedLink.click();
  await expect(page.getByRole("dialog", { name: "Recorded completion", exact: true })).toBeVisible();
  await expect(page).toHaveURL(completedPath!);
  await gotoSettled(page, taskUrl);
  await expect(page.getByRole("heading", { name: task, exact: true })).toBeVisible();

  // Give the route audit representative dynamic supply and procedure pages, created through UI.
  await open(page, "/supplies/new");
  await page.getByLabel(/^Name/).fill(`Audit filter ${suffix}`);
  await page.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: `Audit filter ${suffix}`, exact: true })).toBeVisible();
  await open(page, "/procedures");
  await page.getByRole("button", { name: "New procedure", exact: true }).first().click();
  await page.getByRole("dialog").last().getByLabel(/^Title/).fill(`Audit procedure ${suffix}`);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page).toHaveURL(/\/procedures\/[0-9a-f-]+$/);
});

const surfaces: { name: string; engine?: "webkit"; context: BrowserContextOptions }[] = [
  { name: "desktop", context: { colorScheme: "light", viewport: { width: 1600, height: 1000 } } },
  { name: "narrow-phone", context: { colorScheme: "dark", viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true } },
  { name: "tablet", context: { colorScheme: "light", viewport: { width: 1024, height: 768 }, hasTouch: true } },
  { name: "webkit-phone", engine: "webkit", context: { colorScheme: "dark", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
];
for (const surface of surfaces) test(`route/layout audit: ${surface.name}`, async ({ browser }, info) => {
  // This audit launches its own WebKit browser whatever the project, so it honours the engine knob.
  test.skip(surface.engine === "webkit" && !e2eBrowsers().has("webkit"), BROWSER_EXCLUDED);
  test.setTimeout(240000);
  const ownedBrowser = surface.engine === "webkit" ? await webkit.launch() : null;
  const context = await (ownedBrowser ?? browser).newContext({ ...surface.context, baseURL: e2eBaseUrl(), extraHTTPHeaders: { "x-forwarded-for": nextClientIp() } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors: string[] = [], serverErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(`${new URL(page.url()).pathname}: ${error.message}`));
  page.on("response", response => { if (response.status() >= 500) serverErrors.push(`${response.status()} ${response.url()}`); });
  const visited: string[] = [];
  const dynamic = new Set<string>();
  try {
    await login(page, "lucas");
    expect((await context.request.get("/")).status()).toBe(200);
    for (const route of STATIC_ROUTES) {
      await test.step(route, async () => {
        await open(page, route);
        if (route === "/supplies") {
          await page.getByRole("radio", { name: /^Everything/ }).click();
          await expect(page.getByRole("radio", { name: /^Everything/ })).toBeChecked();
          await expect(page.locator('main a[href^="/supplies/"]').filter({ hasText: /Audit filter|Private supply/ }).first()).toBeVisible();
        }
        const links = await page.locator("main a[href]:visible, [data-record-scope] a[href]:visible").evaluateAll(elements => elements.filter(el => el.getClientRects().length > 0).map(el => el.getAttribute("href") ?? ""));
        for (const link of links) if (DYNAMIC_ROUTE.test(link)) dynamic.add(link);
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { message: `${route} must not horizontally scroll the document` }).toBeLessThanOrEqual(1);
        await expect(page.getByText(/Application error: a (client|server)-side exception/)).toHaveCount(0);
        if (route === "/supplies/shopping") await expect(page.getByText("Nothing to buy", { exact: true })).toBeVisible();
        if (route === "/notifications") {
          const main = page.getByRole("main");
          const link = main.locator("a").filter({ hasText: /another_old power link missing/ }).first();
          await expect(link).toBeAttached();
          if (!await link.isVisible()) {
            await main.locator("details").filter({ hasText: /another_old power link missing/ }).first().locator("summary").click();
          }
          await expect(link).toBeVisible();
        }
        if (route === "/settings/system/integrity") {
          await expect(page.getByText("All registered attachment files are present.", { exact: true })).toBeVisible();
          await expect(page.getByText("No unreferenced files found.", { exact: true })).toBeVisible();
        }
        await page.screenshot({ path: info.outputPath(`${surface.name}-${route.slice(1).replaceAll("/", "-")}.png`) });
        visited.push(route);
      });
    }
    // One accessible detail for each record family; extra task links are included for their workflow state.
    const sampled = new Map<string, string>();
    for (const route of dynamic) { const family = route.split("/")[1]!; if (!sampled.has(family)) sampled.set(family, route); }
    for (const route of sampled.values()) {
      await open(page, route);
      // Completed tasks may only be reachable through a linked project, so also follow
      // record links discovered on detail pages. Sampling one per family keeps this bounded.
      const nestedLinks = await page.locator("main a[href]:visible, [data-record-scope] a[href]:visible").evaluateAll(elements => elements.map(element => element.getAttribute("href") ?? ""));
      for (const link of nestedLinks) {
        const family = link.split("/")[1]!;
        if (DYNAMIC_ROUTE.test(link) && !sampled.has(family)) sampled.set(family, link);
      }
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { message: `${route}: document overflow` }).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath(`${surface.name}-detail-${route.split("/")[1]}.png`) });
      visited.push(route);
    }
    expect([...sampled.keys()].sort(), "all eight fixture record families were audited").toEqual(["documents", "equipment", "plans", "procedures", "projects", "providers", "supplies", "tasks"]);
    await info.attach("route-audit", { body: JSON.stringify({ surface: surface.name, visited, pageErrors, serverErrors }, null, 2), contentType: "application/json" });
    expect(pageErrors, "uncaught browser errors").toEqual([]);
    expect(serverErrors, "HTTP server errors").toEqual([]);
  } finally { await context.close(); await ownedBrowser?.close(); }
});

test("private equipment, supply and project metadata stays private without a valid session", async ({ browser }, info) => {
  test.setTimeout(120000);
  const context = await browser.newContext({ baseURL: e2eBaseUrl(), extraHTTPHeaders: { "x-forwarded-for": nextClientIp() } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const targets: { route: string; name: string }[] = [];
  try {
    await login(page, "lucas");
    const privateSuffix = `Metadata ${Date.now()}`;
    await open(page, "/supplies/new");
    await page.getByLabel(/^Name/).fill(`Private supply ${privateSuffix}`);
    await page.getByRole("button", { name: "Add the item", exact: true }).click();
    await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
    await expect(page.getByRole("heading", { name: `Private supply ${privateSuffix}`, exact: true })).toBeVisible();
    targets.push({ route: new URL(page.url()).pathname, name: `Private supply ${privateSuffix}` });
    await open(page, "/projects/new");
    await page.getByLabel(/^Name/).fill(`Private project ${privateSuffix}`);
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/);
    await expect(page.getByRole("heading", { name: `Private project ${privateSuffix}`, exact: true })).toBeVisible();
    targets.push({ route: new URL(page.url()).pathname, name: `Private project ${privateSuffix}` });
    await open(page, "/equipment");
    await page.getByRole("link", { name: /^Yard lamp/ }).click();
    await expect(page.getByRole("heading", { name: "Yard lamp", exact: true })).toBeVisible();
    targets.push({ route: new URL(page.url()).pathname, name: "Yard lamp" });
    targets.push({ route: "/home-assistant", name: "E2E desktop weather" });
    for (const target of targets) {
      const response = await context.request.get(target.route);
      expect(response.status()).toBe(200);
      expect(await response.text()).toContain(target.name);
    }
    const token = (await context.cookies()).find(cookie => cookie.name.endsWith(".session_token"));
    expect(token).toBeDefined();
    // Retain the real signed token, then revoke its session. Omit the short cookie-cache blob.
    const signedOut = await context.request.post("/api/auth/sign-out", { data: {}, headers: { origin: e2eBaseUrl() } });
    expect(signedOut.ok()).toBe(true);
    for (const mode of ["no-cookie", "revoked-cookie"] as const) {
      const attacker = await browser.newContext({ baseURL: e2eBaseUrl(), extraHTTPHeaders: { "x-forwarded-for": nextClientIp() } });
      try {
        if (mode === "revoked-cookie") await attacker.addCookies([token!]);
        for (const target of targets) {
          const response = await attacker.request.get(target.route, { maxRedirects: 0, headers: { "sec-fetch-mode": "navigate", accept: "text/html" } });
          const body = await response.text();
          expect(response.status(), `${mode} ${target.route}`).toBeLessThan(500);
          expect(body, `${mode}: metadata/body must not expose ${target.name}`).not.toContain(target.name);
          expect(response.headers()["location"] ?? body, `${mode}: rejected session redirects to login`).toContain("/login");
        }
      } finally { await attacker.close(); }
    }
    await info.attach("private-metadata-cases", { body: JSON.stringify({ families: targets.map(target => target.route.split("/")[1]), modes: ["no-cookie", "revoked-cookie"] }), contentType: "application/json" });
  } finally { await context.close(); }
});
