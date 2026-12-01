import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("project costs keep malformed amounts in their own fields until corrected", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/projects/new" });
  const name = `Project cost fixture ${info.project.name} ${Date.now()}`;
  await page.getByLabel(/^Name/).fill(name);
  const budget = page.getByRole("textbox", { name: "Budget", exact: true });
  const actual = page.getByRole("textbox", { name: "Actual cost", exact: true });
  const create = page.getByRole("button", { name: "Create project", exact: true });

  await budget.fill("1 23,50");
  await expect(budget).toHaveAccessibleDescription(/not an amount/);
  await expect(create).toBeDisabled();
  await budget.fill("1 234,50");
  await actual.fill("12,9000");
  await expect(actual).toHaveValue("12,9000");
  await expect(actual).toHaveAttribute("aria-invalid", "true");
  await expect(actual).toHaveAccessibleDescription(/not an amount/);
  await expect(budget).not.toHaveAttribute("aria-invalid", "true");
  await expect(create).toBeDisabled();

  await actual.fill("12,90");
  await create.click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await page.reload();
  await expect(budget).toHaveValue("1234.50");
  await expect(actual).toHaveValue("12.90");
});
