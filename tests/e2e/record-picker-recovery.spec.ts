import { expect, test, type Page, type Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function choose(page: Page, field: string, label: string | RegExp) {
  await page.getByRole("combobox", { name: field, exact: true }).click();
  await page.getByRole("option", { name: label, exact: typeof label === "string" }).click();
}

test("Enter in a project link search keeps the selection without adding a link", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/projects/new" });
  const project = `Link search fixture ${randomUUID().slice(0, 8)}`;
  await page.getByLabel(/^Name/).fill(project);
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("heading", { name: project, exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Link record", exact: true }).press("Enter");
  const search = page.getByRole("searchbox", { name: "Search records", exact: true });
  await search.fill("Yard lamp");
  await choose(page, "Matching record", "Yard lamp");
  const form = page.locator("form").filter({ has: search });
  const projectUrl = new URL(page.url());
  const linkWrites: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === projectUrl.pathname)
      linkWrites.push(request.url());
  });
  await search.fill("No such equipment fixture");
  await expect(page.getByRole("combobox", { name: "Matching record", exact: true })).toHaveText("No matching records");
  await search.press("Enter");
  await expect(search).toBeFocused();
  await expect(page.getByText("Selected Yard lamp", { exact: true })).toBeVisible();
  expect(linkWrites).toHaveLength(0);
  expect(await search.evaluate(element => element.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", isComposing: true, cancelable: true, bubbles: true,
  })))).toBe(true);

  const add = form.getByRole("button", { name: "Add link", exact: true });
  if (isMobile) await add.tap();
  else await add.press("Enter");
  await expect(page.getByRole("link", { name: "Yard lamp", exact: true }).first()).toBeVisible();
  expect(linkWrites).toHaveLength(1);
});

test("record pickers retain the draft across timeouts and search changes", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium record picker recovery fixture.");
  test.setTimeout(60_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.clock.install();
  await login(page, "lucas", { next: "/projects/new" });
  const suffix = randomUUID().slice(0, 8);
  const project = `Picker fixture ${suffix}`;
  const task = `Picker inspection ${suffix}`;
  await page.getByLabel(/^Name/).fill(project);
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("heading", { name: project, exact: true })).toBeVisible();
  const projectUrl = page.url();
  const projectId = new URL(projectUrl).pathname.split("/").at(-1);
  expect(projectId).toBeTruthy();

  let stall = true;
  let rejectProjects = true;
  let oldEquipment: Route | undefined;
  const searches: string[] = [];
  await page.route(/\/api\/project-link-candidates\?/, async (route) => {
    const { searchParams } = new URL(route.request().url());
    const kind = searchParams.get("kind"), query = searchParams.get("q"), offset = searchParams.get("offset");
    searches.push(`${kind}:${query}:${offset}`);
    if (kind === "asset" && query === "slow search" && stall) return;
    if (kind === "asset" && query === "other record") {
      oldEquipment = route;
      return;
    }
    if (kind === "project" && query === "another project" && rejectProjects) {
      await route.fulfill({ status: 503, json: { error: "synthetic_unavailable" } });
      return;
    }
    const candidates = kind === "project"
      ? query === "another project" ? [] : [{ id: projectId, label: project }]
      : kind === "part" ? [{ id: "fixture-supply", label: "Current supply" }]
      : query === "slow search" ? [{ id: "fixture-alternative", label: "Other equipment" }]
      : [{ id: "fixture-equipment", label: "Fixture lamp" }];
    await route.fulfill({ json: { candidates, hasMore: query === "slow search" && offset === "0" } });
  });
  await page.reload();
  await page.getByRole("button", { name: "Link record", exact: true }).click();
  await choose(page, "Matching record", "Fixture lamp");
  const search = page.getByRole("searchbox", { name: "Search records", exact: true });
  const submit = page.getByRole("button", { name: "Add link", exact: true });
  const retry = page.getByRole("button", { name: "Retry record search" });
  await search.fill("slow search");
  await expect.poll(() => searches).toContain("asset:slow search:0");
  await page.clock.fastForward(10_500);
  await expect(page.getByRole("alert").filter({ hasText: "Records could not be loaded." })).toBeVisible();
  await expect(search).toHaveValue("slow search");
  await expect(page.getByText("Selected Fixture lamp")).toBeVisible();
  await expect(submit).toBeEnabled();
  stall = false;
  await retry.click();
  await expect(page.getByRole("button", { name: "More results" })).toBeVisible();
  await page.getByRole("button", { name: "More results" }).click();
  await expect.poll(() => searches).toContain("asset:slow search:25");
  await expect(page.getByText("Selected Fixture lamp")).toBeVisible();

  await search.fill("other record");
  await expect.poll(() => searches).toContain("asset:other record:0");
  await search.fill("same search, different kind");
  await choose(page, "What kind", "Supply");
  await expect(search).toHaveValue("same search, different kind");
  await expect.poll(() => searches).toContain("part:same search, different kind:0");
  await oldEquipment?.fulfill({ json: { candidates: [{ id: "late", label: "Late equipment" }], hasMore: false } }).catch(() => {});
  await expect(submit).toBeDisabled();
  await page.getByRole("combobox", { name: "Matching record", exact: true }).click();
  await expect(page.getByRole("option", { name: "Late equipment" })).toHaveCount(0);
  await page.getByRole("option", { name: "Current supply", exact: true }).click();
  await expect(submit).toBeEnabled();

  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Done linking", exact: true }).click();
  await page.goto("/plans/new");
  await page.getByLabel(/^What needs doing/).fill(task);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true }).locator('a[href^="/tasks/"]').first().click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+$/);
  await page.getByRole("button", { name: "Add task to project", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add task to project", exact: true });
  await choose(page, "Matching record", project);
  const projectSearch = add.getByRole("searchbox", { name: "Search records", exact: true });
  await projectSearch.fill("another project");
  await expect(add.getByRole("alert").filter({ hasText: "Records could not be loaded." })).toBeVisible();
  await expect(add.getByText(`Selected ${project}`)).toBeVisible();
  rejectProjects = false;
  await add.getByRole("button", { name: "Retry record search" }).click();
  await expect(projectSearch).toHaveValue("another project");
  await expect(add.getByRole("combobox", { name: "Matching record" })).toContainText("No matching records");
  await expect(add.getByText(`Selected ${project}`)).toBeVisible();
  await add.getByRole("button", { name: "Add link", exact: true }).click();
  await expect(add).toBeHidden();
  await page.goto(projectUrl);
  await expect(page.getByRole("link", { name: task, exact: true }).first()).toBeVisible();
});
