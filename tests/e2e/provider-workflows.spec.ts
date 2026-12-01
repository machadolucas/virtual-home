import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";
test.use({ extraHTTPHeaders: { "x-forwarded-for": nextClientIp() } });
test("find and contact a provider from their saved phone or email", async ({ page }, info) => {
  await login(page, "lucas", { next: "/providers/new" });
  const stamp = Date.now();
  const name = `Synthetic plumbing ${info.project.name} ${stamp}`;
  const email = `dispatch.${stamp}@example.test`;
  const phone = `+1-202-555-0146;ext=${stamp}`;
  await page.getByLabel("Name", { exact: false }).first().fill(name);
  await page.getByLabel("Trade or service").fill("Plumbing");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit details", exact: true }).click();
  await page.getByLabel("Phone", { exact: true }).fill(phone);
  await page.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(page.getByRole("link", { name: phone, exact: true })).toHaveAttribute("href", `tel:${phone}`);
  const detailPath = new URL(page.url()).pathname;

  await page.goto("/providers");
  const directorySearch = page.getByRole("searchbox", { name: "Find a provider", exact: true });
  await directorySearch.fill(email);
  await directorySearch.press("Enter");
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === email);
  const recordLink = page.getByRole("link", { name, exact: true });
  const row = page.getByRole("listitem").filter({ has: recordLink });
  await expect(recordLink).toHaveAttribute("href", detailPath);
  await expect(row.getByRole("link", { name: `Call ${name} at ${phone}`, exact: true })).toHaveAttribute("href", `tel:${phone}`);
  await expect(row.getByRole("link", { name: `Email ${name} at ${email}`, exact: true })).toHaveAttribute("href", `mailto:${email}`);

  const globalSearch = page.getByRole("combobox", { name: "Search the house", exact: true });
  await globalSearch.fill(phone);
  const providerOption = page.getByRole("group", { name: "Providers", exact: true }).getByRole("option");
  await expect(providerOption).toHaveAccessibleName(`${name} Plumbing`);
  await globalSearch.press("Enter");
  await expect(page).toHaveURL(detailPath);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("button", { name: "Archive provider", exact: true }).click();
  await expect(page.getByRole("button", { name: "Restore", exact: true })).toBeVisible();

  await page.goto(`/providers?q=${encodeURIComponent(email)}`);
  await expect(page.getByRole("heading", { name: "No matching providers" })).toBeVisible();
  await expect(recordLink).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Clear search" })).toHaveAttribute("href", "/providers");
  await page.getByRole("checkbox", { name: "Include archived" }).check();
  await directorySearch.press("Enter");
  await expect(row.getByText("Archived", { exact: true })).toBeVisible();
  await directorySearch.fill(`missing.${email}`);
  await directorySearch.press("Enter");
  await page.getByRole("link", { name: "Clear search" }).click();
  await expect(directorySearch).toHaveValue("");
  await expect(page.getByRole("checkbox", { name: "Include archived" })).toBeChecked();
  await expect(row.getByText("Archived", { exact: true })).toBeVisible();

  await page.goto(`/search?q=${encodeURIComponent(email)}`);
  const archivedResult = page.getByRole("main").getByRole("link", { name: `${name} Plumbing · Archived`, exact: true });
  await expect(archivedResult).toHaveAttribute("href", detailPath);
});
test("optional provider details survive a parked draft and reveal invalid fields on save", async ({ page }) => {
  await login(page, "lucas", { next: "/providers?q=service" });
  const add = page.getByRole("link", { name: "Add provider", exact: true });
  await add.click();
  const record = page.getByRole("dialog", { name: "Add provider", exact: true });
  const name = `Synthetic electrical service ${Date.now()}`;
  const more = record.locator("summary").filter({ hasText: "More provider details" });
  const save = record.getByRole("button", { name: "Save provider", exact: true });
  const website = record.getByRole("textbox", { name: "Website", exact: true });
  const notes = record.getByRole("textbox", { name: "Notes", exact: true });
  const preferred = record.getByRole("checkbox", { name: "Preferred provider", exact: true });
  await expect(record.getByRole("heading")).toHaveCount(1);
  await expect(record.getByRole("textbox")).toHaveCount(4);
  for (const label of ["Trade or service", "Phone", "Email"]) {
    await expect(record.getByRole("textbox", { name: label, exact: true })).toBeVisible();
  }
  await expect(save).toBeDisabled();
  await record.getByRole("textbox", { name: /^Name\s*\(required\)$/ }).fill(name);
  await expect(save).toBeEnabled();
  await more.press("Enter");
  await page.keyboard.press("Tab");
  await expect(record.getByRole("textbox", { name: "Contact person", exact: true })).toBeFocused();
  await notes.fill("Ask for the service desk.");
  await preferred.check();
  await website.fill("broken address");
  await more.press("Enter");
  await save.click();
  await expect(website).toBeFocused();
  await expect(website).toHaveValue("broken address");
  await website.fill("ftp://fixture.example.test");
  await more.press("Enter");
  await save.click();
  await expect(website).toHaveAccessibleDescription(/Use an http or https website/);
  await expect(website).toBeFocused();
  await website.fill("https://fixture.example.test");
  await more.press("Enter");

  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/providers" && url.searchParams.get("q") === "service");
  await expect(page.getByText("1 unsaved draft", { exact: true })).toBeVisible();
  await add.click();
  await expect(website).toBeHidden();
  await more.press("Enter");
  await expect(website).toHaveValue("https://fixture.example.test");
  await expect(preferred).toBeChecked();
  await expect(notes).toHaveValue("Ask for the service desk.");
  await more.press("Enter");
  await save.click();

  const saved = page.getByRole("dialog", { name: "Provider", exact: true });
  await expect(saved.getByRole("heading", { name, exact: true })).toBeVisible();
  await saved.getByRole("button", { name: "Edit details", exact: true }).click();
  await expect(saved.getByRole("textbox")).toHaveCount(9);
  await expect(page).toHaveURL(url => url.searchParams.get("edit") === "1");
  await page.reload();
  await expect(saved.getByRole("textbox")).toHaveCount(9);
  await expect(saved.getByLabel("Website", { exact: true })).toHaveValue("https://fixture.example.test");
  await expect(saved.getByRole("checkbox", { name: "Preferred provider" })).toBeChecked();
  await saved.getByLabel("Trade or service").fill("Electrical");
  await saved.getByRole("button", { name: "Save provider" }).click();
  await expect(saved.getByRole("link", { name: "https://fixture.example.test" })).toHaveAttribute("href", "https://fixture.example.test");
  await expect(saved.getByText("Ask for the service desk.", { exact: true })).toBeVisible();
});

test("an inline provider retains the submitted contact and confirms a lost reply once", async ({ page }, info) => {
  await disableServiceWorkerRegistration(page);
  await login(page, "lucas", { next: "/plans/new" });
  const title = page.getByLabel("What needs doing", { exact: false });
  await title.fill("Synthetic draft remains here");
  await page.locator("summary").filter({ hasText: "More plan details" }).press("Enter");
  await page.getByRole("checkbox", { name: "This normally needs a professional", exact: false }).check();
  const add = page.getByRole("button", { name: "Add provider", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add provider", exact: true });
  await expect(dialog.getByRole("textbox")).toHaveCount(4);
  await expect(dialog.locator("summary")).toHaveCount(0);
  const name = `Inline synthetic ${info.project.name} ${Date.now()}`;
  const email = "contact@example.test";
  const nameField = dialog.getByRole("textbox", { name: /^Name/ });
  await nameField.fill(name);
  await dialog.getByRole("textbox", { name: "Email", exact: true }).fill(email);

  const submissions: string[] = [];
  await page.route((url) => url.pathname === "/plans/new", async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
    submissions.push(request.postData() ?? "");
    if (submissions.length > 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort();
  });
  await dialog.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("retry to confirm the save");
  await expect(page.getByText("Save not confirmed", { exact: true })).toHaveCount(0);
  await expect(nameField).toBeDisabled();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await add.click();
  await expect(nameField).toHaveValue(name);
  await expect(nameField).toBeDisabled();
  await expect(dialog.getByLabel("Email", { exact: true })).toHaveValue(email);

  const observer = await page.context().newPage();
  try {
    await observer.goto(`/providers?q=${encodeURIComponent(name)}`);
    const match = observer.getByRole("link", { name, exact: true });
    const contact = observer.getByRole("link", { name: `Email ${name} at ${email}`, exact: true });
    await expect(match).toHaveCount(1);
    await expect(contact).toHaveAttribute("href", `mailto:${email}`);
    const original = await match.getAttribute("href");
    await dialog.getByRole("button", { name: "Confirm previous save", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/plans\/new$/);
    await expect(title).toHaveValue("Synthetic draft remains here");
    await expect(page.getByRole("combobox", { name: "Usual provider", exact: true })).toHaveText(name);
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toBe(submissions[0]);
    await observer.reload();
    await expect(match).toHaveCount(1);
    await expect(match).toHaveAttribute("href", original!);
    await expect(contact).toHaveAttribute("href", `mailto:${email}`);
  } finally {
    await observer.close();
  }
});
