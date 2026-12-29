import { test, expect } from "@playwright/test";
import { loggedIn, login, nextClientIp } from "./fixtures";

test("owners manage access while members retain ordinary household access", async ({ browser }) => {
  const owner = await loggedIn(browser, "lucas", { next: "/settings/users" });
  const member = await loggedIn(browser, "marja", { next: "/settings/users" });
  try {
    await expect(member.page.getByRole("button", { name: "Add member", exact: true })).toHaveCount(0);
    await expect(member.page.getByRole("button", { name: "Manage member", exact: true })).toHaveCount(0);
    expect((await owner.context.request.post("/api/auth/admin/list-users", { data: {} })).status()).toBe(404);
    await owner.page.getByRole("button", { name: "Add member", exact: true }).click();
    const dialog = owner.page.getByRole("dialog");
    const suffix = Date.now();
    await dialog.getByLabel("Name", { exact: true }).fill(`Test member ${suffix}`);
    await dialog.getByLabel("Username", { exact: true }).fill(`test${suffix}`);
    await dialog.getByLabel("Initial password").fill("synthetic-private-passphrase");
    await dialog.getByRole("button", { name: "Create member", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(owner.page.getByRole("button", { name: "Account: Lucas", exact: true })).toBeVisible();
    await expect(owner.page.getByRole("heading", { name: `Test member ${suffix}`, exact: true })).toBeVisible();
    const createdPanel = owner.page.locator("section").filter({ has: owner.page.getByRole("heading", { name: `Test member ${suffix}`, exact: true }) });
    await createdPanel.getByRole("button", { name: "Manage member", exact: true }).click();
    await dialog.getByLabel("Username", { exact: true }).fill(`renamed${suffix}`);
    await dialog.getByRole("button", { name: "Save member", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(createdPanel).toContainText(`@renamed${suffix}`);
    const marjaPanel = owner.page.locator("section").filter({ has: owner.page.getByRole("heading", { name: "Marja", exact: true }) });
    await marjaPanel.getByRole("button", { name: "Manage member", exact: true }).click();
    await dialog.getByLabel("Active account").uncheck();
    await dialog.getByLabel("Move open work to").selectOption({ label: "Shared household work" });
    await dialog.getByRole("button", { name: "Save member", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await member.page.goto("/today");
    await expect(member.page).toHaveURL(/\/login/);
    await expect(marjaPanel).toContainText("inactive");
    await marjaPanel.getByRole("button", { name: "Manage member", exact: true }).click();
    await dialog.getByLabel("Active account").check();
    await dialog.getByRole("button", { name: "Save member", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(marjaPanel).not.toContainText("inactive");
  } finally { await owner.context.close(); await member.context.close(); }
});

test("Today opens on household work and keeps the records guide optional", async ({ page, isMobile }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas");
  const work = page.locator('main a[href^="/tasks/"]')
    .or(page.getByRole("heading", { name: "Nothing due in the next 30 days", exact: true })).first();
  const region = page.getByRole("region", { name: "How records connect", exact: true });
  const guide = region.getByRole("button", { name: "How records connect", exact: true });
  await expect(page.getByRole("link", { name: "Add work", exact: true })).toHaveCount(1);
  const system = page.getByRole("region", { name: "System status" });
  await expect(system.getByRole("heading")).toBeVisible();
  // The fixture starts disconnected. Its seeded heartbeat can age out during a longer suite.
  const connectionIssue = (await system.getByRole("heading").innerText()) === "Home Assistant unreachable";
  const settings = connectionIssue
    ? { name: "Home Assistant settings", href: "/settings/home-assistant" }
    : { name: "System settings", href: "/settings/system" };
  await expect(system.getByRole("link", { name: settings.name })).toHaveAttribute("href", settings.href);
  const details = system.getByText("Connection details", { exact: true });
  await expect(system.getByText("Worker heartbeat")).toBeHidden();
  await details.press("Enter");
  await expect(system.getByText("Worker heartbeat")).toBeVisible();
  await details.press("Space");
  await expect(work).toBeVisible();
  if (!isMobile) await expect(work).toBeInViewport();
  expect(await work.evaluate(element => {
    const guideHeading = document.getElementById("home-records-guide-title");
    return Boolean(guideHeading && (element.compareDocumentPosition(guideHeading) & Node.DOCUMENT_POSITION_FOLLOWING));
  })).toBe(true);
  await expect(guide).toHaveAttribute("aria-expanded", "false");
  await expect(region.getByRole("link")).toHaveCount(0);

  await guide.press("Enter");
  await expect(region.getByRole("button", { name: "Equipment" })).toHaveAttribute("aria-pressed", "true");
  await expect(region.getByRole("link", { name: "Add equipment" })).toHaveAttribute("href", "/equipment/new");
  await expect(region.getByRole("link", { name: /Home Assistant/ })).toHaveAttribute("href", /home-assistant/);
  const systems = region.getByRole("link", { name: /^Systems/ });
  await expect(systems).toHaveAttribute("href", /^\/equipment\/systems(?:#house-group-[a-z]+)?$/);
  if ((await systems.getAttribute("href")) === "/equipment/systems") {
    await expect(systems).toContainText("Schedule care for a group");
  } else {
    await expect(systems).toHaveAccessibleName(/^Systems (Group|Choose from) \d+/);
  }
  await expect(region.getByRole("link", { name: /Supplies/ })).toHaveAttribute("href", "/supplies");
  const example = region.getByRole("link", { name: /^See (the manual|connections) for / });
  await expect(example).toHaveAttribute("href", /^\/equipment\/[^/?]+\?tab=(documents|connections)$/);
  const unitPath = new URL((await example.getAttribute("href"))!, page.url()).pathname;
  const unitId = unitPath.slice("/equipment/".length);
  const unitLabel = (await example.innerText()).replace(/^See (the manual|connections) for /, "");
  expect(unitLabel).toBeTruthy();
  await info.attach("home-map", { body: await region.screenshot({ scale: "css" }), contentType: "image/png" });
  for (const [step, destinations] of [
    ["Plans", ["/equipment", "/house", "/house?scope=trees", "/procedures", "/plans"]],
    ["Tasks", ["/procedures", "/supplies", "/supplies/shopping", "/providers", "#work-queue"]],
    ["History", ["/equipment", "/documents", "/providers", "/projects", "/history"]],
  ] as const) {
    const button = region.getByRole("button", { name: step, exact: true });
    await button.press("Space");
    await expect(button).toHaveAttribute("aria-pressed", "true");
    const links = await region.getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("href")));
    if (step === "Plans") {
      const plan = region.getByRole("link", { name: /^(Schedule|Review) maintenance for / });
      const href = await plan.getAttribute("href");
      const action = href === `${unitPath}?tab=maintenance` ? "Review" : "Schedule";
      if (action === "Schedule") expect(href).toBe(`/plans/new?equipment=${unitId}`);
      await expect(plan).toHaveText(`${action} maintenance for ${unitLabel}`);
      expect(links.filter(link => link !== href)).toEqual(destinations);
    } else {
      expect(links).toEqual(destinations);
    }
  }
  await region.getByRole("button", { name: "Equipment" }).press("Enter");
  expect(await page.evaluate(() => localStorage.getItem("vh-home-map-collapsed"))).toBe("0");
  await region.getByRole("link", { name: /^Documents/ }).press("Enter");
  await expect(page).toHaveURL(/\/documents$/);
  await page.goBack();
  await expect(guide).toHaveAttribute("aria-expanded", "true");
  await guide.press("Space");
  await page.reload();
  await expect(guide).toHaveAttribute("aria-expanded", "false");
  expect(await page.evaluate(() => localStorage.getItem("vh-home-map-collapsed"))).toBe("1");

  await page.evaluate(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() { throw new DOMException("Storage unavailable", "SecurityError"); },
    });
  });
  await guide.press("Enter");
  await expect(region.getByRole("link", { name: /^Documents/ })).toBeVisible();
  await guide.press("Space");
  await expect(region.getByRole("link")).toHaveCount(0);
});

test("Today relationships and reversible HA ignore remain usable on a narrow phone", async ({ browser }) => {
  const { context, page } = await loggedIn(browser, "lucas");
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    await expect(page.getByRole("heading", { name: "Work queue", exact: true })).toBeVisible();
    const guide = page.getByRole("button", { name: "How records connect", exact: true });
    await expect(guide).toHaveAttribute("aria-expanded", "false");
    await guide.click();
    await page.reload();
    await expect(guide).toHaveAttribute("aria-expanded", "true");
    const map = page.getByRole("region", { name: "How records connect" });
    await expect(map.getByRole("link", { name: /^Systems/ })).toBeVisible();
    expect(await map.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await map.getByRole("button", { name: "Plans" }).click();
    await expect(map.getByRole("link", { name: /^Trees/ })).toBeVisible();
    expect(await map.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const maintenance = map.getByRole("link", { name: /^(Schedule|Review) maintenance for / });
    const label = (await maintenance.innerText()).trim();
    await maintenance.press("Enter");
    if (label.startsWith("Schedule")) {
      const target = page.getByRole("combobox", { name: /^What it is attached to/ });
      await expect(target).toBeVisible();
      expect(label).toContain((await target.innerText()).trim());
    } else {
      await expect(page.getByRole("tab", { name: "Maintenance", exact: true })).toHaveAttribute("aria-selected", "true");
    }
    await page.goBack();
    await expect(map).toBeVisible();
    await page.getByRole("link", { name: "Mine and shared", exact: true }).click();
    await expect(page).toHaveURL(/scope=mine/);
    await page.getByRole("link", { name: /Needs action/ }).click();
    await expect(page).toHaveURL(/queue=attention/);
    await map.getByRole("button", { name: "Tasks", exact: true }).press("Enter");
    await map.getByRole("link", { name: "View tasks", exact: true }).press("Enter");
    await expect(page).toHaveURL(url => url.hash === "#work-queue" &&
      url.searchParams.get("scope") === "mine" && url.searchParams.get("queue") === "attention");
    await expect(page.getByRole("heading", { name: "Work queue", exact: true })).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.goto("/settings/home-assistant?q=E2E%20desktop%20weather");
    await expect(page).toHaveURL(url => url.pathname === "/home-assistant" && url.searchParams.get("q") === "E2E desktop weather");
    const row = page.locator("li").filter({ hasText: "E2E desktop weather" }).filter({ has: page.getByRole("button", { name: /^(Ignore|Restore)$/ }) });
    await expect(row).toHaveCount(1);
    await row.getByRole("button", { name: "Ignore", exact: true }).click();
    await expect(row).toHaveCount(0);
    await page.reload();
    await expect(row).toHaveCount(0);
    await page.getByRole("button", { name: /Device filters/ }).click();
    await page.getByRole("switch", { name: /Show ignored items/ }).click();
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("button")).toHaveCount(1);
    await row.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(row.getByRole("button", { name: "Ignore", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await context.close(); }
});
