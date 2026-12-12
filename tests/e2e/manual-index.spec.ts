import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("review maintenance directly from the cover, compare conflicting sources and resume a draft", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals&q=Indexed" });
  await page.getByRole("link", { name: /Indexed care guide\.pdf/ }).click();
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const summary = file.getByText("Maintenance in this manual", { exact: true });
  const panel = file.locator("details").filter({ hasText: "Maintenance in this manual" });
  await expect(file.getByText("Page 1 / 7", { exact: true })).toBeVisible();
  await summary.press("Enter");
  const review = panel.getByRole("link", { name: /Clean the filter every three weeks.*Review schedule/ });
  await expect(review).toHaveCount(1);
  const conflict = panel.getByRole("listitem").filter({ hasText: "Different intervals listed" });
  await expect(conflict).toContainText("Inspect the vent");
  await expect(conflict.getByRole("link")).toHaveCount(0);
  await expect(conflict.getByRole("button", { name: "Page 6", exact: true })).toBeVisible();
  await review.press("Enter");
  const draft = page.getByRole("dialog", { name: "Schedule from Indexed care guide.pdf · page 4" });
  const title = draft.getByLabel(/^What needs doing/);
  await expect(title).toHaveValue("Clean the filter");
  await expect(draft.getByRole("spinbutton", { name: /^Every/ })).toHaveValue("3");
  await expect(draft.getByRole("combobox", { name: /^Unit/ })).toHaveText("weeks");
  await expect(draft.getByRole("button", { name: "Create schedule" })).toBeDisabled();
  expect([...new URL(page.url()).searchParams.keys()]).toEqual(["filePage"]);
  await title.fill("Keep my filter care edits");
  await draft.getByRole("link", { name: "Indexed care guide.pdf · page 4", exact: true }).press("Enter");
  await expect(file.getByText("Page 4 / 7", { exact: true })).toBeVisible();
  if (!await panel.evaluate(element => element.hasAttribute("open"))) await summary.press("Enter");
  await conflict.getByRole("button", { name: "Page 6", exact: true }).click();
  await expect(file.getByText("Page 6 / 7", { exact: true })).toBeVisible();
  await expect(summary).toBeFocused();
  await summary.press("Enter");
  await review.press("Enter");
  await expect(title).toHaveValue("Keep my filter care edits");
});
