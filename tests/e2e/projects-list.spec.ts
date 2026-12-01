import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("Projects filters as you type and retains the query after closing or reloading", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/projects" });
  const stamp = String(Date.now());
  const fixtures = [
    { name: `Exterior outlets ${stamp}`, status: "In progress" },
    { name: `Kitchen lighting ${stamp}`, status: "Planned" },
    { name: `Bathroom shelves ${stamp}`, status: "Idea" },
    { name: `Repair shed trim ${stamp}`, status: "Done", startedOn: "2025-03-01" },
    { name: `Replace windows ${stamp}`, status: "Abandoned" },
    { name: `Garage cabinet ${stamp}`, status: "Idea" },
  ] as const;
  const main = page.getByRole("main");
  const createLink = main.getByRole("link", { name: "New project", exact: true });
  const form = page.getByRole("dialog", { name: "New project", exact: true });
  const record = page.getByRole("dialog", { name: "Project", exact: true });

  for (const fixture of fixtures) {
    await createLink.press("Enter");
    await form.getByLabel(/^Name/).fill(fixture.name);
    if (fixture.status !== "Idea") {
      await form.getByRole("button", { name: /^Project details/ }).press("Enter");
      await form.getByRole("combobox", { name: "Status", exact: true }).click();
      await page.getByRole("option", { name: fixture.status, exact: true }).click();
    }
    if ("startedOn" in fixture) await form.getByLabel("Started on", { exact: true }).fill(fixture.startedOn);
    await form.getByRole("button", { name: "Create project", exact: true }).click();
    await expect(record.getByRole("heading", { name: fixture.name, exact: true })).toBeVisible();
    await page.goto("/projects");
  }

  const search = main.getByRole("searchbox", { name: "Find a project by name", exact: true });
  const current = main.getByRole("region", { name: "In progress and planned", exact: true });
  const ideas = main.getByRole("region", { name: "Ideas", exact: true });
  const closed = main.getByRole("region", { name: "Closed projects", exact: true });
  const historyLength = await page.evaluate(() => history.length);
  await search.pressSequentially(stamp);
  await expect(page).toHaveURL(url => url.pathname === "/projects" && url.searchParams.get("q") === stamp);
  const searchRegion = main.getByRole("search", { name: "Projects", exact: true });
  await expect(searchRegion.getByRole("status")).toHaveText("6 matching projects");
  const links = main.getByRole("region").getByRole("link");
  await expect(links).toHaveCount(fixtures.length);
  for (const fixture of fixtures) {
    await expect(main.getByRole("link", { name: fixture.name, exact: true })).toHaveAccessibleDescription(fixture.status);
  }
  await expect(current.getByRole("link").first()).toHaveAccessibleName(fixtures[0].name);
  await expect(current.getByRole("link").last()).toHaveAccessibleName(fixtures[1].name);
  await expect(ideas.getByRole("link")).toHaveCount(2);
  await expect(closed.getByRole("link")).toHaveCount(2);
  await expect(links.first()).toHaveAccessibleName(fixtures[0].name);

  const onlyOutlets = `óutlets ${stamp}`;
  await search.fill(onlyOutlets);
  await expect(page).toHaveURL(url => url.searchParams.get("q") === onlyOutlets);
  await expect(searchRegion.getByRole("status")).toHaveText("1 matching project");
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  const filtered = page.url();
  const project = current.getByRole("link", { name: fixtures[0].name, exact: true });
  await expect(current.getByRole("link")).toHaveCount(1);
  await expect(ideas).toHaveCount(0);
  await expect(closed).toHaveCount(0);
  await project.press("Enter");
  await expect(record.getByRole("heading", { name: fixtures[0].name, exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(filtered);
  await expect(search).toHaveValue(onlyOutlets);
  await expect(project).toBeFocused();
  await project.press("Enter");
  await expect(record).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(filtered);
  await expect(record).toBeHidden();
  await expect(project).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(filtered);
  await expect(search).toHaveValue(onlyOutlets);
  await expect(current.getByRole("link")).toHaveCount(1);

  await search.fill(`No match ${stamp}`);
  await expect(main.getByRole("heading", { name: "No matching projects", exact: true })).toBeVisible();
  const clear = searchRegion.getByRole("button", { name: "Clear search", exact: true });
  await expect(clear).toHaveCount(1);
  await clear.press("Enter");
  await expect(page).toHaveURL("/projects");
  await expect(search).toBeFocused();
  await expect(closed.getByRole("link", { name: fixtures[4].name, exact: true })).toBeVisible();
});
