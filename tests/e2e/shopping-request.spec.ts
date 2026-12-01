import { expect, test, type Page } from "@playwright/test";
import { addDaysLocal } from "@/domain/time";
import { loggedIn, login, nextClientIp } from "./fixtures";

const shopping = "/supplies/shopping";
test.use({ serviceWorkers: "block" });

async function createSupply(page: Page, name: string) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.context().route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/supplies/new" });
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("button", { name: "Add the item", exact: true }).press("Enter");
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  await expect(supply.getByRole("heading", { name, exact: true })).toBeVisible();
  return { supply, path: new URL(page.url()).pathname };
}

function shoppingRow(page: Page, name: string) {
  return page.getByRole("listitem").filter({ has: page.getByRole("link", { name, exact: true }) });
}

test("a one-time request survives a lost reply and clears as the two units arrive", async ({ page, browser }, info) => {
  const name = `One-time batteries ${info.project.name} ${Date.now()}`;
  const { supply, path } = await createSupply(page, name);
  await page.goto(shopping);
  const row = shoppingRow(page, name);
  await expect(row).toHaveCount(0);
  await page.getByRole("button", { name: "Add to shopping list", exact: true }).press("Enter");
  const add = page.getByRole("dialog", { name: "Add to shopping list", exact: true });
  await add.getByRole("combobox", { name: "Supply", exact: true }).press("Enter");
  await page.getByRole("option", { name, exact: true }).click();
  const amount = add.getByRole("textbox", { name: "Quantity to buy", exact: true });
  await expect(amount).toHaveValue("1");
  await amount.fill("2");

  const submissions: string[] = [];
  const shoppingUrl = (url: URL) => url.pathname === shopping;
  await page.route(shoppingUrl, async route => {
    const post = route.request();
    if (post.method() !== "POST" || !post.headers()["next-action"]) return route.continue();
    submissions.push(post.postData() ?? "");
    if (submissions.length !== 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await add.getByRole("button", { name: "Add to list", exact: true }).press("Enter");
  const confirm = add.getByRole("button", { name: "Confirm request", exact: true });
  await expect(confirm).toBeVisible();
  await expect(amount).toBeDisabled();
  const original = await page.context().cookies();
  const other = await loggedIn(browser, "marja");
  try {
    await page.context().addCookies(await other.context.cookies());
    await confirm.press("Enter");
    await expect(add.getByRole("alert")).toContainText("account that started this entry");
    await expect(amount).toHaveValue("2");
    await expect(amount).toBeDisabled();
  } finally {
    await page.context().addCookies(original);
    await other.context.close();
  }
  await confirm.press("Enter");
  await expect(add).toBeHidden();
  expect(submissions).toHaveLength(3);
  expect(submissions[1]).toBe(submissions[0]);
  expect(submissions[2]).toBe(submissions[0]);
  await page.unroute(shoppingUrl);
  await expect(row).toContainText("One-time request for 2 pcs");

  await page.getByRole("main").getByRole("link", { name: "All supplies", exact: true }).press("Enter");
  await page.getByRole("radio", { name: /^To buy\b/ }).press("Enter");
  await expect(page).toHaveURL(url => url.pathname === "/supplies" && url.searchParams.get("filter") === "low");
  const listed = page.getByRole("main").locator(`a[href="${path}"]`);
  await expect(listed).toContainText("0 pcs");
  await listed.press("Enter");
  await expect(supply.getByText("Nothing has moved yet", { exact: true })).toBeVisible();
  await supply.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await page.getByRole("main").getByRole("link", { name: "Shopping list", exact: true }).press("Enter");

  async function receiveOne() {
    await row.getByRole("button", { name: `Record arrival for ${name}`, exact: true }).press("Enter");
    const receipt = page.getByRole("dialog", { name: `Record arrival for ${name}`, exact: true });
    await receipt.getByRole("textbox", { name: /^How much arrived/ }).fill("1");
    await receipt.getByRole("button", { name: "Record receipt", exact: true }).press("Enter");
    await expect(receipt).toBeHidden();
  }
  await receiveOne();
  await expect(row).toContainText("One-time request for 1 pc");
  await expect(row.getByText("1 pcs", { exact: true })).toBeVisible();
  await receiveOne();
  await expect(row).toHaveCount(0);
  await page.goto(path);
  await expect(supply.locator("header").getByText("2 pcs", { exact: true })).toBeVisible();
  const ledger = supply.getByRole("table", { name: `Stock movements for ${name}, newest first` });
  await expect(ledger.getByRole("cell", { name: "+1 pcs", exact: true })).toHaveCount(2);
  await expect(supply.getByRole("button", { name: "Add to shopping list", exact: true })).toBeVisible();
});

test("a supply request editor protects a newer quantity and removal leaves the shelf alone", async ({ page }, info) => {
  const name = `One-time filter ${info.project.name} ${Date.now()}`;
  const { supply } = await createSupply(page, name);
  await supply.getByRole("button", { name: "Add to shopping list", exact: true }).press("Enter");
  const add = page.getByRole("dialog", { name: "Add to shopping list", exact: true });
  await expect(add.getByText(name, { exact: true })).toBeVisible();
  await add.getByRole("button", { name: "Add to list", exact: true }).press("Enter");
  await expect(add).toBeHidden();
  await supply.getByRole("button", { name: "Edit request", exact: true }).press("Enter");
  const edit = page.getByRole("dialog", { name: "Edit shopping request", exact: true });
  const amount = edit.getByRole("textbox", { name: "Quantity to buy", exact: true });
  await amount.fill("3");
  const second = await page.context().newPage();
  try {
    await second.goto(shopping);
    const row = shoppingRow(second, name);
    await row.getByRole("button", { name: "Edit request", exact: true }).press("Enter");
    const current = second.getByRole("dialog", { name: "Edit shopping request", exact: true });
    await current.getByRole("textbox", { name: "Quantity to buy", exact: true }).fill("5");
    await current.getByRole("button", { name: "Save quantity", exact: true }).press("Enter");
    await expect(row).toContainText("One-time request for 5 pcs");

    const save = edit.getByRole("button", { name: "Save quantity", exact: true });
    await save.press("Enter");
    await expect(edit.getByRole("alert")).toContainText("changed while you were editing");
    await expect(amount).toHaveValue("3");
    await expect(save).toBeDisabled();
    await edit.getByRole("button", { name: "Load current request", exact: true }).press("Enter");
    await expect(amount).toHaveValue("5");
    await edit.getByRole("button", { name: "Remove request", exact: true }).press("Enter");
    await expect(edit).toBeHidden();
    await second.reload();
    await expect(row).toHaveCount(0);
    await expect(supply.getByText("Nothing has moved yet", { exact: true })).toBeVisible();
  } finally { await second.close(); }
});

test("a stale receipt applies only after reviewing the new request and a future delivery leaves it open", async ({ page }, info) => {
  const name = `Receipt review fixture ${info.project.name} ${Date.now()}`;
  const { supply, path } = await createSupply(page, name);
  await supply.getByRole("button", { name: "Add to shopping list", exact: true }).press("Enter");
  const add = page.getByRole("dialog", { name: "Add to shopping list", exact: true });
  await add.getByRole("textbox", { name: "Quantity to buy", exact: true }).fill("2");
  await add.getByRole("button", { name: "Add to list", exact: true }).press("Enter");
  await expect(add).toBeHidden();
  await page.goto(shopping);
  const row = shoppingRow(page, name);
  await row.getByRole("button", { name: `Record arrival for ${name}`, exact: true }).press("Enter");
  const receipt = page.getByRole("dialog", { name: `Record arrival for ${name}`, exact: true });
  await expect(receipt.getByRole("checkbox", { name: /one-time request for 2 pcs/ })).toBeChecked();
  const amount = receipt.getByRole("textbox", { name: /^How much arrived/ });
  await amount.fill("1");

  const second = await page.context().newPage();
  try {
    await second.goto(path);
    const record = second.getByRole("dialog", { name: "Supply", exact: true });
    await record.getByRole("button", { name: "Edit request", exact: true }).press("Enter");
    const edit = second.getByRole("dialog", { name: "Edit shopping request", exact: true });
    await edit.getByRole("textbox", { name: "Quantity to buy", exact: true }).fill("5");
    await edit.getByRole("button", { name: "Save quantity", exact: true }).press("Enter");
    await expect(edit).toBeHidden();

    const save = receipt.getByRole("button", { name: "Record receipt", exact: true });
    await save.press("Enter");
    await expect(receipt.getByRole("alert")).toContainText("The one-time quantity changed.");
    await expect(save).toBeDisabled();
    await expect(amount).toHaveValue("1");
    await second.reload();
    await expect(record.getByText("Nothing has moved yet", { exact: true })).toBeVisible();

    await receipt.getByRole("button", { name: "Use current request of 5 pcs", exact: true }).press("Enter");
    await expect(receipt.getByRole("checkbox", { name: /one-time request for 5 pcs/ })).toBeChecked();
    await expect(amount).toHaveValue("1");
    await save.press("Enter");
    await expect(receipt).toBeHidden();
    await expect(row).toContainText("One-time request for 4 pcs");
    await second.reload();
    const ledger = record.getByRole("table", { name: `Stock movements for ${name}, newest first` });
    await expect(ledger.getByRole("cell", { name: "+1 pcs", exact: true })).toHaveCount(1);

    await record.getByRole("button", { name: "Add purchase", exact: true }).press("Enter");
    const purchase = second.getByRole("dialog", { name: "Record a purchase", exact: true });
    await purchase.getByRole("textbox", { name: /^How much arrived/ }).fill("3");
    await purchase.locator("summary").filter({ hasText: "Receipt details" }).press("Enter");
    const date = purchase.getByLabel("When it arrived", { exact: true });
    await date.fill(addDaysLocal(await date.inputValue(), 1));
    await expect(purchase.getByText("This future delivery keeps the one-time request on Shopping.", { exact: true })).toBeVisible();
    await purchase.getByRole("button", { name: "Record it", exact: true }).press("Enter");
    await expect(purchase).toBeHidden();
    await expect(ledger.getByRole("cell", { name: "+3 pcs", exact: true })).toHaveCount(1);
    const shelf = record.locator("header").filter({ has: second.getByRole("heading", { name, exact: true }) });
    await expect(shelf.getByText("1 pcs", { exact: true })).toBeVisible();
    await expect(shelf.getByText("3 pcs due in after today", { exact: true })).toBeVisible();
    await page.reload();
    await expect(row).toContainText("One-time request for 4 pcs");
  } finally { await second.close(); }
});
