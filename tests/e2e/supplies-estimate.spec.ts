import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("reopening uses the current lot estimate and an open stale draft cannot overwrite it", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  // Keep the first device's form open on its earlier snapshot, as when live events are interrupted.
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/supplies/new" });
  const create = page.getByRole("dialog", { name: "New supply", exact: true });
  await create.getByRole("textbox", { name: /^Name(?:\(required\))?$/ }).fill(`Fixture estimate ${Date.now()}`);
  await create.getByRole("combobox", { name: "Counting" }).click();
  await page.getByRole("option", { name: /^Estimated remaining/ }).click();
  await create.getByRole("combobox", { name: "Unit" }).click();
  await page.getByRole("option", { name: "l", exact: true }).click();
  // Estimates use open lots, so their setup stays visible while optional details are collapsed.
  await expect(create.getByRole("textbox", { name: "Specification", exact: true })).toBeHidden();
  await create.getByRole("checkbox", { name: /^Track individual lots/ }).check();
  await create.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  const path = new URL(page.url()).pathname;
  const lotName = "Fixture 5 l can";
  await page.getByRole("button", { name: "Add a lot", exact: true }).click();
  const lot = page.getByRole("dialog", { name: "Add a lot", exact: true });
  await lot.getByRole("textbox", { name: /^Label(?:\(required\))?$/ }).fill(lotName);
  const fullSize = lot.getByRole("textbox", { name: /^Full size/ });
  await fullSize.fill("5,");
  await expect(fullSize).toHaveAccessibleDescription(/Enter a valid quantity/);
  await expect(lot.getByRole("button", { name: "Add the lot", exact: true })).toBeDisabled();
  await fullSize.fill("5");
  await lot.getByRole("checkbox", { name: /^This one is open/ }).check();
  await lot.getByRole("button", { name: "Add the lot", exact: true }).click();
  await expect(lot).toBeHidden();

  const openEstimate = async (target: Page) => {
    await target.getByRole("button", { name: "Set estimate", exact: true }).click();
    return target.getByRole("dialog", { name: "How much is left?", exact: true });
  };
  const estimate = await openEstimate(page);
  const range = estimate.getByRole("slider", { name: "Remaining", exact: true });
  await range.fill("70");
  const save = estimate.getByRole("button", { name: "Save the estimate", exact: true });
  await save.click();
  await expect(estimate).toBeHidden();
  await expect(page.getByText("70 % left", { exact: true })).toBeVisible();
  await openEstimate(page);
  await expect(range).toHaveValue("70");
  await range.fill("80");

  const other = await page.context().newPage();
  try {
    await disableServiceWorkerRegistration(other);
    await other.goto(path);
    const otherEstimate = await openEstimate(other);
    const otherRange = otherEstimate.getByRole("slider", { name: "Remaining", exact: true });
    await expect(otherRange).toHaveValue("70");
    await otherRange.fill("43");
    const otherSave = otherEstimate.getByRole("button", { name: "Save the estimate", exact: true });
    const resume = Promise.withResolvers<void>();
    await other.route(path, async route => {
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    const saving = other.waitForRequest(req => req.method() === "POST" && Boolean(req.headers()["next-action"]));
    try {
      await otherSave.click();
      await saving;
      await expect(otherSave).toBeDisabled();
    } finally { resume.resolve(); }
    await expect(otherEstimate).toBeHidden();
    await expect(other.getByText("43 % left", { exact: true })).toBeVisible();

    await expect(range).toHaveValue("80");
    await save.click();
    await expect(estimate.getByRole("alert")).toContainText("The open lot changed");
    await expect(range).toHaveValue("80");
    await expect(save).toBeDisabled();
    await estimate.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByText("43 % left", { exact: true })).toBeVisible();
    await openEstimate(page);
    await expect(range).toHaveValue("43");
    await save.click();
    await expect(estimate).toBeHidden();
    await expect(page.getByText("estimate set to 43%", { exact: true })).toBeVisible();
    await expect(page.getByText("estimate set to 80%", { exact: true })).toHaveCount(0);
  } finally {
    await other.close();
  }
});
