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
  await expect(viewAll).toBeVisible();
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
