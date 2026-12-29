import { expect, test, type Page } from "@playwright/test";
import { haFixtureKey, login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

async function record(page: Page, name: string, model?: string) {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.route("**/api/events?view=activity", route => route.abort());
  await login(page, "lucas", { next: "/equipment/new" });
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.getByRole("combobox", { name: "Location", exact: true }).click();
  await page.getByRole("option", { name: /^Room B(?:\s|$)/ }).click();
  if (model) {
    await create.getByText(/Additional details/).press("Enter");
    await create.getByRole("textbox", { name: "Manufacturer", exact: true }).fill("Synthetic");
    await create.getByRole("textbox", { name: "Model", exact: true }).fill(model);
  }
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(unit.getByRole("heading", { name, exact: true })).toBeVisible();
  return unit;
}

test("from a device search, keep a renamed sensor without also linking its switch", async ({ page }, info) => {
  const key = haFixtureKey(info.project.name);
  const old = `sensor.former_probe_${key}`;
  const unit = await record(page, `Meter ${key} ${Date.now()}`);
  const overview = unit.getByRole("tabpanel", { name: "Overview" });
  await overview.getByRole("button", { name: "Link Home Assistant" }).click();
  const dialog = page.getByRole("dialog", { name: "Link a Home Assistant device" });
  await dialog.getByRole("searchbox", { name: "Search Home Assistant" }).fill(old);
  await dialog.getByRole("list", { name: "Home Assistant devices" }).getByRole("button").filter({ hasText: old }).press("Enter");
  await dialog.getByRole("button", { name: "Choose only this reading" }).press("Enter");
  const one = page.getByRole("dialog", { name: "Link a Home Assistant entity" });
  await expect(one).toContainText(`Previously ${old}`);
  await expect(one).toContainText(`Only this reading from Inspector ${key} probe`);
  await one.getByRole("button", { name: "Link it", exact: true }).press("Enter");
  await expect(one).toBeHidden();
  await overview.getByRole("button", { name: "Home Assistant", exact: true }).click();
  const connections = unit.getByRole("tabpanel", { name: "Connections" });
  await expect(connections).toContainText(`sensor.inspector_${key}_probe`);
  await expect(connections.getByRole("switch", { name: "Probe switch" })).toHaveCount(0);
});

test("offer the existing unit in single and batch import, requiring an explicit choice", async ({ page }, info) => {
  const key = haFixtureKey(info.project.name);
  const name = `Desk logger ${key} ${Date.now()}`;
  const device = `Inspector ${key} logger`;
  await record(page, name, `Series ${key} logger`);
  await page.goto("/home-assistant");
  await page.getByRole("button", { name: `New equipment from ${device}`, exact: true }).click();
  const single = page.getByRole("dialog", { name: device, exact: true });
  await expect(single).toContainText("Same make and model in Room B");
  await expect(single).toContainText(name);
  await single.getByRole("button", { name: "Use existing" }).press("Enter");
  await expect(single.getByRole("button", { name: "Link it", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.getByRole("checkbox", { name: `Select ${device} for bulk import`, exact: true }).check();
  await page.getByRole("button", { name: "Review 1", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review equipment" });
  const save = review.getByRole("button", { name: "Import 1", exact: true });
  await expect(save).toBeDisabled();
  await review.getByRole("button", { name: "Link existing" }).click();
  await expect(review.getByRole("button", { name: "Link existing" })).toHaveAttribute("aria-pressed", "true");
  await save.click();
  await expect(review).toBeHidden();
  await expect(page.getByRole("button", { name: "Dismiss import summary" })).toBeFocused();
  await expect(page.getByText(`Already ${name}`, { exact: true })).toBeVisible();
  await expect(page.getByText("1 linked to existing equipment", { exact: true })).toBeVisible();
});
