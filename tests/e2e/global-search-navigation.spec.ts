import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

const discardPrompt = "You have unsaved changes. Discard them and leave?";

test("keyboard search navigation asks before leaving an unsaved service record", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const documentsUrl = page.url();
  const query = "Yard lamp";
  const draft = "Still entering the details from the fixture service visit.";

  await page.getByRole("button", { name: "New service record", exact: true }).click();
  const notes = page.getByLabel("Notes", { exact: true });
  await notes.fill(draft);

  const search = page.getByRole("combobox", { name: "Search the house", exact: true });
  const viewAll = page.getByRole("option", { name: "View all results", exact: true });
  await search.fill(query);
  await expect(page.getByRole("option", { name: /^Yard lamp/ }).first()).toBeVisible();
  await search.press("ArrowUp");
  await expect(viewAll).toHaveAttribute("aria-selected", "true");

  const decide = async (choice: "accept" | "dismiss") => {
    await Promise.all([
      page.waitForEvent("dialog", { timeout: 5000 }).then(async (dialog) => {
        const message = dialog.message();
        await dialog[choice]();
        expect(message).toBe(discardPrompt);
      }),
      search.press("Enter"),
    ]);
  };
  await decide("dismiss");
  await expect(page).toHaveURL(documentsUrl);
  await expect(notes).toHaveValue(draft);
  await expect(search).toHaveValue(query);
  await expect(search).toBeFocused();
  await expect(viewAll).toHaveAttribute("aria-selected", "true");

  await decide("accept");
  await expect(page).toHaveURL((url) => url.pathname === "/search" && url.searchParams.get("q") === query);
  await expect(page.getByRole("heading", { name: "Search", exact: true })).toBeVisible();
  await expect(notes).toHaveCount(0);
});

test("both search views distinguish the installed replacement and open the correct equipment record", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const name = `Search fixture ${info.project.name} ${Date.now()}`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).first().fill(name);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).first().click();
  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const oldUrl = page.url();
  const oldPath = new URL(oldUrl).pathname;

  await equipment.getByText("Replace or take out of service", { exact: true }).press("Enter");
  await equipment.getByRole("button", { name: "Replace equipment", exact: true }).click();
  const replace = page.getByRole("dialog", { name: `Replace ${name}`, exact: true });
  await replace.getByRole("button", { name: "Record the replacement", exact: true }).click();
  await expect(page).not.toHaveURL(oldUrl);
  await expect(page).toHaveURL(/\/equipment\/[0-9a-f-]+$/);
  const newPath = new URL(page.url()).pathname;

  await page.goto("/equipment");
  const search = page.getByRole("combobox", { name: "Search the house", exact: true });
  await search.fill(name);
  const options = page.getByRole("group", { name: "Equipment", exact: true }).getByRole("option");
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toHaveAccessibleName(new RegExp(`${name}.*In service`));
  await expect(options.nth(1)).toHaveAccessibleName(new RegExp(`${name}.*Replaced`));
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
  await search.press("Enter");
  await expect(page).toHaveURL(newPath);
  await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();

  await equipment.getByRole("button", { name: "Close", exact: true }).click();
  await expect(equipment).toBeHidden();
  await search.fill(name);
  const viewAll = page.getByRole("option", { name: "View all results", exact: true });
  await expect(viewAll).toBeVisible();
  await viewAll.click();
  const links = page.getByRole("main").getByRole("link", { name: new RegExp(`^${name}`) });
  await expect(links).toHaveCount(2);
  await expect(links.nth(0)).toHaveAccessibleName(new RegExp(`${name}.*In service`));
  await expect(links.nth(0)).toHaveAttribute("href", newPath);
  await expect(links.nth(1)).toHaveAccessibleName(new RegExp(`${name}.*Replaced`));
  await expect(links.nth(1)).toHaveAttribute("href", oldPath);
  await links.nth(1).click();
  await expect(page).toHaveURL(oldPath);
  await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
});

test("keyboard users can distinguish work sections in the sidebar and open them from either search", async ({ page, isMobile }) => {
  test.skip(isMobile, "The desktop sidebar has expanded and collapsed modes.");
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/today" });
  const sidebar = page.getByRole("navigation", { name: "Sections", exact: true });
  const projects = sidebar.getByRole("link", { name: "Projects", exact: true });
  const plans = sidebar.getByRole("link", { name: "Maintenance plans", exact: true });
  await projects.focus();
  await page.keyboard.press("Tab");
  await expect(plans).toBeFocused();
  await expect(plans).toHaveAccessibleDescription("Schedules and due dates");
  await plans.press("Enter");
  await expect(page).toHaveURL(/\/plans$/);
  await expect(plans).toHaveAttribute("aria-current", "page");

  const collapse = page.getByRole("button", { name: "Collapse sidebar", exact: true });
  await collapse.press("Enter");
  await expect(page.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute("aria-expanded", "false");
  await projects.focus();
  await page.keyboard.press("Tab");
  await expect(plans).toBeFocused();
  await expect(page.getByRole("tooltip")).toContainText("Schedules and due dates");

  const search = page.getByRole("combobox", { name: "Search the house", exact: true });
  const jump = page.getByRole("group", { name: "Go to section", exact: true });
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await search.fill("instructions");
  const instructions = jump.getByRole("option", { name: /Procedures.*Instructions and checklists/ });
  await expect(instructions).toHaveAttribute("aria-selected", "true");
  await search.press("Enter");
  await expect(page).toHaveURL(/\/procedures$/);
  await expect(sidebar.getByRole("link", { name: "Procedures", exact: true })).toHaveAttribute("aria-current", "page");

  await page.keyboard.press("/");
  await search.fill("maintenance schedules");
  await expect(jump.getByRole("option", { name: /Maintenance plans/ })).toHaveAttribute("aria-selected", "true");
  await search.press("ArrowUp");
  await expect(page.getByRole("option", { name: "View all results", exact: true })).toHaveAttribute("aria-selected", "true");
  await search.press("Enter");
  await expect(page).toHaveURL(url => url.pathname === "/search" && url.searchParams.get("q") === "maintenance schedules");
  const results = page.getByRole("main");
  await expect(results.getByRole("heading", { name: "Go to section", exact: true })).toBeVisible();
  await results.getByRole("link", { name: /Maintenance plans.*Schedules and due dates/ }).press("Enter");
  await expect(page).toHaveURL(/\/plans$/);
  await page.getByRole("button", { name: "Expand sidebar", exact: true }).press("Enter");
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(plans).toHaveAttribute("aria-current", "page");
});

test("the header opens full results before the preview responds and after it fails", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/today" });
  const slowQuery = "Yard lamp";
  const failedQuery = "instructions";
  await page.route(/\/api\/search\?/, async (route) => {
    const query = new URL(route.request().url()).searchParams.get("q");
    if (query === slowQuery) return; // Hold the preview until navigation aborts it.
    if (query === failedQuery) await route.fulfill({ status: 503, body: "Synthetic preview failure" });
    else await route.continue();
  });
  const search = page.getByRole("combobox", { name: "Search the house", exact: true });
  const all = page.getByRole("option", { name: "View all results", exact: true });
  const requested = page.waitForRequest((req) => new URL(req.url()).searchParams.get("q") === slowQuery && req.url().includes("/api/search?"));
  await search.fill(slowQuery);
  await requested;
  await expect(all).toBeInViewport();
  await search.press("Enter");
  await expect(page).toHaveURL(url => url.pathname === "/search" && url.searchParams.get("q") === slowQuery);
  await expect(page.getByRole("main").getByRole("link", { name: /^Yard lamp/ }).first()).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL("/today");
  await search.fill(failedQuery);
  await expect(page.getByText("Search preview unavailable.", { exact: true })).toBeVisible();
  await all.click();
  await expect(page).toHaveURL(url => url.pathname === "/search" && url.searchParams.get("q") === failedQuery);
  await expect(page.getByRole("main").getByRole("link", { name: /Procedures.*Instructions and checklists/ })).toBeVisible();
});

test("arrow navigation reveals the selected search preview and leaves full results in reach", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/today" });
  const groups = [
    { kind: "equipment", label: "Equipment" },
    { kind: "supplies", label: "Supplies" },
    { kind: "tasks", label: "Tasks" },
  ].map(group => ({
    ...group,
    hasMore: true,
    hits: Array.from({ length: 8 }, (_, index) => ({
      id: String(index),
      label: `Synthetic ${group.kind} result ${index + 1}`,
      secondary: null,
      href: "/plans",
    })),
  }));
  await page.route(/\/api\/search\?/, route => route.fulfill({ json: { groups } }));

  const search = page.getByRole("combobox", { name: "Search the house", exact: true });
  const first = page.getByRole("option", { name: "Synthetic equipment result 1", exact: true });
  const last = page.getByRole("option", { name: "Synthetic tasks result 8", exact: true });
  const all = page.getByRole("option", { name: "View all results", exact: true });
  await search.fill("synthetic");
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(all).toBeInViewport({ ratio: 1 });
  await expect(last).not.toBeInViewport();

  await search.press("ArrowUp");
  await expect(all).toHaveAttribute("aria-selected", "true");
  await search.press("ArrowUp");
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(last).toBeInViewport({ ratio: 0.95 });
  await expect(all).toBeInViewport({ ratio: 1 });
  await expect(search).toBeFocused();
  await search.press("Enter");
  await expect(page).toHaveURL("/plans");
});
