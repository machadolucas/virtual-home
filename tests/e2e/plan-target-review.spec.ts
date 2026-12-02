import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_PLACEABLE_NAMES, login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function chooseTarget(page: Page, editor: Locator, name: string) {
  const field = editor.getByRole("combobox", { name: /^What it is attached to/ });
  await field.press("Space");
  await page.getByRole("searchbox", { name: "Search options" }).fill(name);
  await page.getByRole("option", { name: new RegExp(`^${name}(?:$|\\s)`) }).click();
  await expect(field).toContainText(name);
}

test("review a changed plan target without losing parked notes or silently moving the plan", async ({ page, context }) => {
  test.slow();
  await context.setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans/new" });
  const [first, second, proposed, movedAgain] = E2E_PLACEABLE_NAMES;
  const title = `Fixture lamp inspection ${Date.now()}`;
  const create = page.getByRole("dialog", { name: "New maintenance plan", exact: true });
  await create.getByLabel(/^What needs doing/).fill(title);
  await chooseTarget(page, create, first);
  await create.getByRole("radio", { name: /^Start today/ }).check();
  await create.getByRole("button", { name: "Create the plan" }).press("Enter");
  const plan = page.getByRole("dialog", { name: "Maintenance plan", exact: true });
  await expect(plan.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const path = new URL(page.url()).pathname;
  const other = await context.newPage();
  const otherPlan = other.getByRole("dialog", { name: "Maintenance plan", exact: true });
  async function moveInOtherTab(name: string) {
    await other.goto(path);
    await otherPlan.getByRole("button", { name: "Edit plan", exact: true }).press("Enter");
    await chooseTarget(other, otherPlan, name);
    await otherPlan.getByRole("button", { name: "Save changes", exact: true }).press("Enter");
    await expect(otherPlan.getByRole("button", { name: "Edit plan", exact: true })).toBeVisible();
  }

  for (const [decision, latest] of [["Keep", second], ["Use", first]] as const) {
    const notes = `Notes to keep when choosing ${decision}`;
    await plan.getByRole("button", { name: "Edit plan", exact: true }).press("Enter");
    await chooseTarget(page, plan, proposed);
    await plan.getByLabel("Notes", { exact: true }).fill(notes);
    await plan.getByRole("button", { name: "View plan", exact: true }).press("Enter");
    await moveInOtherTab(latest);

    await plan.getByRole("button", { name: "Edit plan", exact: true }).press("Enter");
    const save = plan.getByRole("button", { name: "Save changes", exact: true });
    await save.press("Enter");
    const review = plan.getByRole("alert").filter({ hasText: "target changed" });
    await expect(review).toContainText(`Current target: ${latest}`);
    await expect(review).toBeFocused();
    await expect(review).toBeInViewport();
    await expect(save).toBeDisabled();
    await expect(plan.getByLabel("Notes", { exact: true })).toHaveValue(notes);
    const accepted = decision === "Keep" ? latest : proposed;
    await review.getByRole("button", { name: `${decision} ${accepted}`, exact: true }).press("Enter");
    await expect(plan.getByRole("combobox", { name: /^What it is attached to/ })).toContainText(accepted);
    await moveInOtherTab(movedAgain);
    await save.press("Enter");
    await expect(review).toContainText(`Current target: ${movedAgain}`);
    await expect(save).toBeDisabled();
    await expect(plan.getByLabel("Notes", { exact: true })).toHaveValue(notes);
    await review.getByRole("button", { name: `Use ${accepted}`, exact: true }).press("Enter");
    if (decision === "Use") {
      const duration = plan.getByLabel("Roughly how long", { exact: true });
      await duration.fill("0");
      await save.press("Enter");
      const invalid = plan.getByRole("alert").filter({ hasText: "Something in the form is not valid" });
      await expect(invalid).toBeVisible();
      await chooseTarget(page, plan, second);
      await expect(invalid).toBeVisible();
      await expect(duration).toHaveValue("0");
      await chooseTarget(page, plan, accepted);
      await duration.fill("15");
    }
    await save.press("Enter");
    await expect(plan.getByRole("button", { name: "Edit plan", exact: true })).toBeVisible();
    await expect(plan.getByText(notes, { exact: true })).toBeVisible();
    await expect(plan.locator("dt", { hasText: "Attached to" }).locator("..")).toContainText(accepted);
  }
  await other.close();
});
