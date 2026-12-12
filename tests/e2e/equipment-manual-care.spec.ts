import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function openSuggestions(page: Page, project: string) {
  const name = `Filter rig ${project} ${Date.now()}`;
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals&q=Indexed" });
  await page.getByRole("link", { name: /Indexed care guide\.pdf/ }).click();
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const toggle = file.getByText("Link to equipment or project", { exact: true });
  await expect(toggle).toBeVisible();
  if (!await toggle.evaluate(summary => summary.closest("details")?.open)) await toggle.press("Enter");
  await file.getByRole("button", { name: "Add new equipment", exact: true }).press("Enter");
  const form = file.getByRole("form", { name: "New equipment for this file" });
  await form.getByLabel(/^Equipment name/).fill(name);
  await form.getByRole("button", { name: "Add equipment and link file" }).press("Enter");
  await file.getByRole("region", { name: "Linked records" }).getByRole("link", { name, exact: true }).press("Enter");

  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  const summary = unit.getByText("3 maintenance suggestions", { exact: true });
  const card = unit.locator("details").filter({ has: page.getByText("3 maintenance suggestions", { exact: true }) });
  await summary.press("Enter");
  const path = new URL(page.url()).pathname;
  return { card, summary, path, name };
}

test("review suggested maintenance from the unit, compare conflicting sources and recognize its saved schedule", async ({ page }, info) => {
  const { card, summary, path, name } = await openSuggestions(page, info.project.name);
  const unitId = path.split("/").at(-1)!;
  const compare = card.getByRole("listitem").filter({ hasText: "Instructions differ" });
  await expect(compare).toContainText("Inspect the vent");
  await expect(compare.getByRole("link", { name: /Review/ })).toHaveCount(0);
  await expect(compare.getByRole("link")).toHaveCount(2);
  const review = card.getByRole("link", { name: /Clean the filter every three weeks.*Review schedule/ });
  await expect(review).toHaveCount(1);
  await review.press("Enter");
  const draft = page.getByRole("dialog", { name: "Schedule from Indexed care guide.pdf · page 4" });
  await expect(draft.getByLabel(/^What needs doing/)).toHaveValue("Clean the filter");
  await expect(draft.getByRole("combobox", { name: /^Where the work applies/ })).toHaveText(name);
  await expect(draft.getByRole("spinbutton", { name: /^Every/ })).toHaveValue("3");
  await expect(draft.getByRole("link", { name: /Indexed care guide.pdf/ })).toHaveAttribute("href", new RegExp("page=4&fromEquipment=" + unitId));
  await draft.getByRole("radio", { name: /^Start today/ }).check();
  await draft.getByRole("button", { name: "Create schedule", exact: true }).press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: "Clean the filter", exact: true })).toBeVisible();
  const saved = new URL(page.url()).pathname;
  await page.goto(path);
  await summary.press("Enter");
  await expect(card.getByRole("link", { name: /^Existing schedule/ })).toHaveAttribute("href", saved);
  await expect(review).toHaveCount(0);
});

test("choose two reminders on equipment and safely retry after a lost response", async ({ page }, info) => {
  await page.route("**/api/events?view=activity", route => route.abort());
  const { card, path, summary } = await openSuggestions(page, info.project.name);
  const open = card.getByRole("button", { name: "Choose reminders" });
  await open.press("Enter");
  const form = card.getByRole("form", { name: "Reminders from manuals" });
  await expect(form.getByText(/conflicting instructions/)).toBeVisible();
  await expect(form.getByText("Inspect the vent", { exact: true })).toHaveCount(0);
  await expect(form.getByRole("button", { name: "Start schedules" })).toBeDisabled();
  const first = form.getByRole("button", { name: /Every 1 year.*First due/ });
  const second = form.getByRole("button", { name: /Every 3 weeks.*First due/ });
  await first.press("Enter");
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await form.getByRole("button", { name: "Back to suggestions" }).press("Enter");
  await open.press("Enter");
  await expect(first).toHaveAttribute("aria-pressed", "false");
  await first.press("Space");
  await second.click();
  await expect(form.getByRole("checkbox")).not.toBeChecked();
  const sent: string[] = [];
  await page.route("**/*", async route => {
    const req = route.request();
    if (req.method() !== "POST" || !req.headers()["next-action"]) return route.continue();
    sent.push(req.postData()!);
    if (sent.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await form.getByRole("button", { name: "Start 2 schedules" }).click();
  await expect(form.getByText(/No confirmation came back/)).toBeVisible();
  await expect(first).toBeDisabled();
  await form.getByRole("button", { name: "Confirm saved schedules" }).press("Enter");
  await expect(form).toHaveCount(0);
  await expect(card.getByRole("link", { name: /^Existing schedule/ })).toHaveCount(2);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);
  await page.goto(path);
  await summary.press("Enter");
  await expect(open).toHaveCount(0);
  await expect(card.getByRole("link", { name: /^Existing schedule/ })).toHaveCount(2);
});

test("a parked equipment draft keeps its name and selected reminder above a scrolled record", async ({ page }, info) => {
  const { card, name, path } = await openSuggestions(page, info.project.name);
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  const caption = unit.locator("[data-record-name]");
  await expect(caption).toHaveAttribute("title", name);
  await expect(unit).toHaveAccessibleDescription(new RegExp(name));
  await card.getByRole("button", { name: "Choose reminders" }).press("Enter");
  const second = card.getByRole("button", { name: /Every 3 weeks.*First due/ });
  await second.click();
  await expect(unit.getByText("Draft", { exact: true })).toBeVisible();
  await expect(caption).toBeInViewport();
  expect((await caption.boundingBox())!.y).toBeLessThan(72);
  await unit.getByRole("button", { name: "Close", exact: true }).click();
  await expect(unit).toBeHidden();
  const parked = page.locator(".vh-record-drafts");
  await parked.locator("summary").click();
  const link = parked.getByRole("link", { name: "Equipment", exact: true });
  await expect(link).toHaveAccessibleDescription(name);
  await expect(link).toHaveAttribute("href", path);
  await link.click();
  await expect(caption).toHaveAttribute("title", name);
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await card.getByRole("button", { name: "Back to suggestions" }).press("Enter");
  await expect(unit.getByText("Draft", { exact: true })).toHaveCount(0);
  await expect(parked).toHaveCount(0);
});
