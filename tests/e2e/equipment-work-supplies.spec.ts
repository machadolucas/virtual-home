import { expect, test, type Locator, type Page } from "@playwright/test";
import { localDateOf } from "@/domain/time";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function selectOption(page: Page, trigger: Locator, name: string) {
  await trigger.click();
  const search = page.getByRole("searchbox", { name: "Search options" });
  if (await search.isVisible()) await search.fill(name);
  await page.getByRole("option").filter({ has: page.getByText(name, { exact: true }) }).click();
}

async function setupUnit(page: Page, unitName: string, supply: string, amount: string) {
  await page.goto("/supplies/new");
  await page.getByLabel(/^Name/).fill(supply);
  await page.getByRole("button", { name: "Add the item", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: supply, exact: true })).toBeVisible();

  await page.goto("/equipment/new");
  await page.getByLabel(/^Name/).fill(unitName);
  await page.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await unit.getByRole("tab", { name: "Maintenance", exact: true }).press("Enter");
  await unit.getByRole("button", { name: "Edit consumables", exact: true }).press("Enter");
  const edit = page.getByRole("dialog", { name: "What this unit consumes", exact: true });
  await edit.getByRole("button", { name: "Add a line", exact: true }).press("Enter");
  await selectOption(page, edit.getByRole("combobox", { name: "Item this unit consumes" }), supply);
  await edit.getByRole("combobox", { name: "What role it plays" }).click();
  await page.getByRole("option", { name: "Filter", exact: true }).click();
  await edit.getByRole("textbox", { name: "How many it takes" }).fill(amount);
  await edit.getByRole("button", { name: "Save", exact: true }).press("Enter");
  await expect(unit.getByRole("link", { name: supply, exact: true })).toBeVisible();
  return new URL(page.url()).pathname.split("/").at(-1)!;
}

test("a manual schedule keeps supplies reviewable when the selected unit changes", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja");
  const suffix = `${info.project.name} ${Date.now()}`;
  const a = `Inlet A ${suffix}`, b = `Inlet B ${suffix}`;
  const first = `Mesh pad ${suffix}`, second = `Cloth pad ${suffix}`;
  await setupUnit(page, a, first, "2");
  await setupUnit(page, b, second, "3");

  await page.goto("/documents?category=manuals");
  const filename = `Inlet care ${suffix}.pdf`;
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([`Clean the inlet. ${suffix}`]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await selectOption(page, reader.getByRole("combobox", { name: "Equipment or project" }), a);
  await reader.getByRole("button", { name: "Link file", exact: true }).press("Enter");
  await expect(reader.getByRole("region", { name: "Linked records" }).getByRole("link", { name: a })).toBeVisible();
  await reader.getByRole("link", { name: "Schedule maintenance from this page" }).press("Enter");
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename} · page 1` });
  const title = `Clean the inlet ${suffix}`;
  await draft.getByLabel(/^What needs doing/).fill(title);
  await expect(draft.getByRole("combobox", { name: /^Where the work applies/ })).toHaveText(a);
  await draft.getByRole("spinbutton", { name: /^Every/ }).fill("3");
  await draft.getByRole("radio", { name: /Choose the first due date/ }).check();
  await draft.getByLabel(/^First task due on/).fill(localDateOf(Date.now(), "Europe/Helsinki"));
  const details = draft.locator("summary").filter({ hasText: "More plan details" });
  const target = draft.getByRole("combobox", { name: /^Where the work applies/ });
  const save = draft.getByRole("button", { name: "Create schedule", exact: true });
  const addA = draft.getByRole("button", { name: `Add 2 pcs of ${first} as Filter` });
  await details.press("Enter");
  await addA.press("Enter");
  await expect(addA).toHaveCount(0);
  await expect(draft.getByRole("region", { name: `Supplies saved for ${a}` })).toContainText("Already added");
  await details.press("Enter");

  await selectOption(page, target, b);
  const review = draft.getByRole("region", { name: "Review supplies for the changed target" });
  await expect(review).toContainText(`Chosen for ${a}`);
  await expect(review).toContainText(`${first} · 2 pcs`);
  await expect(save).toBeDisabled();
  await selectOption(page, target, a);
  await expect(review).toHaveCount(0);
  await expect(save).toBeEnabled();
  await selectOption(page, target, b);
  await review.getByRole("button", { name: `Remove ${first} from this work` }).press("Enter");
  await expect(save).toBeEnabled();
  await details.press("Enter");
  await expect(draft.getByRole("region", { name: `Supplies saved for ${a}` })).toHaveCount(0);
  await draft.getByRole("button", { name: `Add 3 pcs of ${second} as Filter` }).press("Enter");
  await save.press("Enter");

  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(plan.getByRole("link", { name: `${filename} · page 1` })).toBeVisible();
  await plan.locator('a[href^="/tasks/"]:visible').first().press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Complete…", exact: true }).press("Enter");
  const record = page.getByRole("dialog", { name: "Record work" });
  await expect(record.getByRole("spinbutton", { name: `Quantity of ${second} used, in pcs` })).toHaveValue("3");
  await expect(record.getByRole("spinbutton", { name: `Quantity of ${first} used, in pcs` })).toHaveCount(0);
  await page.goto("/supplies/shopping");
  const need = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: second, exact: true }) });
  await expect(need.getByText("3 pcs", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: first, exact: true })).toHaveCount(0);
});

test("a quick task can keep an edited supply on another target and recover a failed read", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas");
  const suffix = `${info.project.name} ${Date.now()}`;
  const unit = `Extractor ${suffix}`, supply = `Sponge ${suffix}`;
  const id = await setupUnit(page, unit, supply, "2");
  const endpoint = `/api/equipment/${id}/maintenance-supplies`;
  let reads = 0;
  await page.route(url => url.pathname === endpoint, async route => {
    reads++;
    if (reads === 1) return route.fulfill({ status: 503, body: "{}" });
    return route.continue();
  });
  await page.goto(`/tasks/new?equipment=${id}`);
  const draft = page.getByRole("dialog", { name: `Add work for ${unit}`, exact: true });
  const title = `Inspect fixture ${suffix}`;
  await draft.getByLabel(/^What needs doing/).fill(title);
  expect(reads).toBe(0);
  await draft.getByRole("button", { name: "Repeat or add details", exact: true }).press("Enter");
  await draft.getByRole("button", { name: "Retry saved supplies" }).press("Enter");
  await draft.getByRole("button", { name: `Add 2 pcs of ${supply} as Filter` }).press("Enter");
  await selectOption(page, draft.getByRole("combobox", { name: "Part", exact: true }), supply);
  await draft.getByRole("spinbutton", { name: "Quantity (pcs)", exact: true }).fill("4");
  await draft.getByRole("button", { name: "Update quantity", exact: true }).press("Enter");
  await selectOption(page, draft.getByRole("combobox", { name: /^What it is attached to/ }), "Room A");
  const review = draft.getByRole("region", { name: "Review supplies for the changed target" });
  await expect(review).toContainText(`${supply} · 4 pcs`);
  await review.getByRole("button", { name: `Keep ${supply} for Room A`, exact: true }).press("Enter");
  await draft.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Complete…", exact: true }).press("Enter");
  const quantity = page.getByRole("dialog", { name: "Record work" }).getByRole("spinbutton", { name: `Quantity of ${supply} used, in pcs` });
  await expect(quantity).toHaveValue("4");
  const mismatch = await page.request.get(endpoint, { headers: { "x-vh-account": "a-different-member" } });
  expect(mismatch.status()).toBe(403);
  expect(await mismatch.json()).toEqual({ error: "plan_material_account_changed" });
});
