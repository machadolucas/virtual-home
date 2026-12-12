import { expect, test } from "@playwright/test";
import { addDaysLocal, localDateOf } from "@/domain/time";
import type { NotificationSnapshot } from "@/server/queries/notifications";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("a member follows an open household alert from Today and resolves it by counting stock", async ({ page, request }) => {
  const anonymous = await request.get("/api/notifications?includeAcknowledged=1");
  expect(anonymous.status()).toBe(401);

  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/supplies/new" });
  const partName = `Attention filter ${Date.now()}`;
  const createSupply = page.getByRole("dialog", { name: "New supply", exact: true });
  await createSupply.getByLabel(/^Name/).fill(partName);
  await createSupply.getByRole("button", { name: "Add the item", exact: true }).click();
  await expect(page).toHaveURL(/\/supplies\/[0-9a-f-]+$/);
  const supplyPath = new URL(page.url()).pathname;

  // Make a real stock discrepancy through the household's ordinary completion form.
  await page.goto("/today");
  await page.getByRole("link", { name: "Add work", exact: true }).press("Enter");
  const taskForm = page.getByRole("dialog", { name: "Add work", exact: true });
  await taskForm.getByLabel(/^What needs doing/).fill("Check alert fixture");
  await taskForm.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  const tomorrow = addDaysLocal(localDateOf(Date.now(), "Europe/Helsinki"), 1);
  await taskForm.getByLabel(/^Due date/).fill(tomorrow);
  await taskForm.getByRole("button", { name: "Repeat or add details", exact: true }).click();
  await taskForm.getByRole("combobox", { name: "Part", exact: true }).click();
  await page.getByRole("option", { name: `${partName} pcs`, exact: true }).click();
  await taskForm.getByRole("button", { name: "Add", exact: true }).click();
  await taskForm.getByRole("button", { name: "Create task", exact: true }).click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Complete…", exact: true }).click();
  const completion = page.getByRole("dialog", { name: "Record work", exact: true });
  await completion.getByRole("radio", { name: "Note the discrepancy", exact: true }).check();
  await completion.getByRole("button", { name: "Record completion", exact: true }).click();
  await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toBeVisible();

  const openAlertsPath = "/notifications?includeAcknowledged=1";
  const alertSnapshot = async (includeAcknowledged = false) => {
    const response = await page.request.get(`/api/notifications?includeAcknowledged=${includeAcknowledged ? "1" : "0"}`);
    expect(response.ok()).toBe(true);
    expect(response.headers()["cache-control"]).toContain("no-store");
    return await response.json() as NotificationSnapshot;
  };

  await page.goto("/today");
  const openAlerts = page.getByRole("region", { name: "Household alerts", exact: true });
  const openCount = parseInt(await openAlerts.getByRole("heading").innerText(), 10);
  expect(openCount).toBeGreaterThan(0);
  await expect(openAlerts.getByRole("link", { name: /unseen household/ })).toHaveAttribute("href", "/notifications");
  await expect(page.getByRole("heading", { name: "Work queue", exact: true })).toBeInViewport();
  await openAlerts.getByRole("link", { name: "Review all open alerts", exact: true }).press("Enter");
  await expect(page).toHaveURL(openAlertsPath);

  const main = page.getByRole("main");
  const all = main.getByRole("link", { name: "All open alerts", exact: true });
  const unseen = main.getByRole("link", { name: "Unseen only", exact: true });
  await expect(all).toHaveAttribute("aria-current", "page");
  const alert = main.getByRole("listitem").filter({ hasText: partName });
  const destination = alert.getByRole("link");
  await expect(alert).toContainText("at -1 pcs. Choose Count stock");
  await expect(destination).toHaveAttribute("href", supplyPath);
  await destination.press("Enter");
  const supply = page.getByRole("dialog", { name: "Supply", exact: true });
  await expect(supply.getByRole("heading", { name: partName, exact: true })).toBeVisible();
  const countStock = supply.getByRole("button", { name: /^(Count stock|Stock take)$/ });
  await expect(countStock).toBeVisible();
  expect((await alertSnapshot()).alerts.find(row => row.href === supplyPath)?.acknowledgedAtMs).toBeNull();
  await supply.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(openAlertsPath);

  await alert.getByRole("button", { name: "Mark seen", exact: true }).press("Enter");
  await expect(alert.getByText("Seen by Marja", { exact: true })).toBeVisible();
  expect((await alertSnapshot()).alerts.find(row => row.href === supplyPath)).toBeUndefined();
  expect((await alertSnapshot(true)).alerts.find(row => row.href === supplyPath)?.acknowledgedByName).toBe("Marja");

  await unseen.press("Enter");
  await expect(page).toHaveURL("/notifications");
  await expect(unseen).toHaveAttribute("aria-current", "page");
  await expect(alert).toHaveCount(0);

  await page.goto("/today");
  if (openCount === 1) await expect(openAlerts.getByRole("heading")).toHaveCount(0);
  else await expect(openAlerts.getByRole("heading")).toHaveText(new RegExp(`^${openCount - 1} unseen household`));
  await openAlerts.getByRole("link", { name: "Review all open alerts", exact: true }).press("Enter");
  await expect(alert.getByText("Seen by Marja", { exact: true })).toBeVisible();
  await destination.press("Enter");
  await countStock.press("Enter");
  const count = page.getByRole("dialog", { name: /^(Count stock|Count what is actually there)$/ });
  await count.getByRole("textbox", { name: /^(Quantity on the shelf|What you counted)/ }).fill("0");
  await count.getByRole("button", { name: /^(Save count|Record the count)$/ }).press("Enter");
  await expect(count).toBeHidden();
  await expect.poll(async () => (await alertSnapshot(true)).alerts.some(row => row.href === supplyPath)).toBe(false);
  await supply.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(openAlertsPath);
  await expect(alert).toHaveCount(0);
});

test("routine HA name changes have a browseable history and stay out of the attention list", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/notifications" });
  const nav = page.getByRole("navigation", { name: "Alert view" });
  await nav.getByRole("link", { name: "All open alerts" }).press("Enter");
  await expect(page.getByText("Routine fixture rename", { exact: true })).toHaveCount(0);
  await page.goto("/settings/home-assistant");
  await page.getByRole("link", { name: "Name change history" }).press("Enter");
  const history = page.getByRole("region", { name: "Home Assistant name changes" });
  await expect(history.getByText("binary_sensor.hall_26", { exact: true })).toBeVisible();
  await expect(history.getByText("Previously binary_sensor.hall_25", { exact: true })).toBeVisible();
  await history.getByRole("link", { name: "Older changes" }).press("Enter");
  await expect(history.getByText("Previously binary_sensor.hall_0", { exact: true })).toBeVisible();
  await expect(history.getByRole("link", { name: "Older changes" })).toHaveCount(0);
  await history.getByRole("link", { name: "Newer changes" }).press("Enter");
  await expect(history.getByText("Page 1 of 2")).toBeVisible();
  await history.getByRole("link", { name: "Back to Home Assistant" }).press("Enter");
  await expect(page).toHaveURL(/\/settings\/home-assistant#device-import$/);
});
