import { expect, test } from "@playwright/test";
import { haFixtureKey, loggedIn, login, nextClientIp } from "./fixtures";

test("owner reconnects a missing phone without typing a service name or changing another phone", async ({ browser, page }, info) => {
  test.skip(process.env.VH_E2E_PHONE_DIRECTORY !== "1", "Use the isolated phone directory fixture.");
  const key = haFixtureKey(info.project.name);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: `/settings/users#phone-old-${key}`, expectPath: "/settings/users" });
  const member = await loggedIn(browser, "marja", { next: "/settings/users" });
  try {
    await expect(member.page.getByRole("button", { name: /Reconnect reminders/ })).toHaveCount(0);
    await expect(member.page.locator("body")).not.toContainText("notify.mobile_app_");
    const row = page.locator(`#phone-old-${key}`);
    await expect(row).toContainText("Home Assistant no longer lists this phone");
    await row.getByRole("button", { name: "Reconnect reminders for Lucas" }).click();
    const dialog = page.getByRole("dialog", { name: "Reconnect reminders for Lucas" });
    const save = dialog.getByRole("button", { name: "Use this phone" });
    await expect(save).toBeDisabled();
    await dialog.getByRole("combobox", { name: /Phone in Home Assistant/ }).click();
    const service = `notify.mobile_app_updated_${key}`;
    await page.getByRole("option").filter({ hasText: new RegExp(service + "$") }).first().click();
    await expect(dialog.getByLabel("Phone label", { exact: false })).not.toBeEmpty();
    await save.click();
    await expect(dialog).toBeHidden();
    await expect(row).toContainText(service);
    await expect(row).not.toContainText("Home Assistant no longer lists this phone");
    await expect(page.locator(`[id^="phone-old-"]:not(#phone-old-${key})`)).toHaveCount(3);
    await page.reload();
    await expect(row).toContainText(service);
  } finally {
    await member.context.close();
  }
});
