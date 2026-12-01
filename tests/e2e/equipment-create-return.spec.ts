import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

for (const direct of [true, false]) {
  test(`save new equipment and close to its ${direct ? "directory" : "original list"} without reopening the form`, async ({ page }) => {
    await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
    const list = direct ? "/equipment" : "/equipment?context=new-unit";
    await login(page, "marja", { next: direct ? "/equipment/new" : list });
    if (!direct) await page.getByRole("link", { name: "Add equipment", exact: true }).click();
    const name = `Quick addition ${Date.now()}`;
    const form = page.getByRole("dialog", { name: "New equipment", exact: true });
    await form.getByRole("textbox", { name: /^Name/ }).fill(name);
    const documents: string[] = [];
    page.on("request", r => { if (r.resourceType() === "document" && r.isNavigationRequest()) documents.push(r.url()); });
    await form.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
    const record = page.getByRole("dialog", { name: "Equipment", exact: true });
    await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
    await record.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(page).toHaveURL(url => url.pathname + url.search + url.hash === list);
    await expect(page.getByRole("main").getByRole("link", { name: new RegExp(`^${name}\\b`) })).toBeVisible();
    await expect(form).toBeHidden();
    expect(documents).toEqual([]);
  });
}
