import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { haFixtureKey, login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("offer the unit named by a manual's model code and file it only when chosen", async ({ page }, info) => {
  const key = haFixtureKey(info.project.name);
  const code = `AX-23-${key}`;
  const unit = `Test ${key} air cleaner`;
  const filename = `Guide ${Date.now()} ${code}.pdf`;
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  await page.getByLabel("Choose manual", { exact: true }).setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename]),
  });
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const hints = file.getByRole("region", { name: "Possible equipment for this manual" });
  const linked = file.getByRole("region", { name: "Linked records" });
  await expect(hints).toContainText(unit);
  await expect(hints).toContainText(`${code} in the file name`);
  await expect(hints.getByRole("button")).toHaveCount(1);
  await expect(linked).toHaveCount(0);
  await expect(file).not.toContainText(`SN-804-${key}`);
  await file.getByRole("combobox", { name: "Equipment or project", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search options", exact: true });
  await search.fill(`${code} air`);
  await expect(page.getByRole("option", { name: new RegExp(unit) })).toBeVisible();
  await search.press("Escape");
  await hints.getByRole("button", { name: new RegExp(`File manual with ${unit}`) }).press("Enter");
  await expect(linked.getByRole("link", { name: unit, exact: true })).toBeVisible();
  await expect(hints).toBeHidden();
  await page.goto("/documents?category=manuals");
  const query = page.getByRole("textbox", { name: "Search documents", exact: true });
  await query.fill(`air cleaner ${code}`);
  await query.press("Enter");
  await expect(page.getByRole("link", { name: new RegExp(filename) })).toBeVisible();
});
