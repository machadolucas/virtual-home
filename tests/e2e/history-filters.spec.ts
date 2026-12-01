import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("History retains rapid filter changes while an earlier navigation is pending", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/history?type=voided&target=asset:missing-fixture" });
  const filters = page.getByRole("button", { name: "Filters", exact: true });
  const openFilters = async () => {
    if (await filters.getAttribute("aria-expanded") === "false") await filters.press("Enter");
  };
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  await expect(filters).toHaveAccessibleDescription("Unavailable target · Voided completions");
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await openFilters();
  await expect(page.getByRole("combobox", { name: "Target", exact: true })).toContainText("Unavailable target");
  const voided = page.getByRole("checkbox", { name: "Voided completions", exact: true });
  await expect(voided).toBeChecked();
  await page.goto("/history?type=skipped");
  await expect(filters).toHaveAccessibleDescription("Skipped");
  await openFilters();
  const from = page.getByLabel("From", { exact: true });
  const to = page.getByLabel("To", { exact: true });
  const skipped = page.getByRole("checkbox", { name: "Skipped", exact: true });
  const completions = page.getByRole("checkbox", { name: "Completions", exact: true });
  const fromDate = "2026-01-03";
  const toDate = "2026-10-19";
  await expect(skipped).toBeChecked();
  await expect(voided).not.toBeChecked();

  const isFirstFilter = (url: URL) => url.pathname === "/history"
    && url.searchParams.get("from") === fromDate && !url.searchParams.has("to");
  const release = Promise.withResolvers<void>();
  await page.route(isFirstFilter, async route => {
    await release.promise;
    await route.continue().catch(() => { /* The newer navigation can cancel this request. */ });
  }, { times: 1 });
  try {
    const first = page.waitForRequest(request => isFirstFilter(new URL(request.url())));
    await from.fill(fromDate);
    await first;
    await expect(from).toHaveValue(fromDate);
    await to.fill(toDate);
    await completions.check();
    await expect(from).toHaveValue(fromDate);
    await expect(to).toHaveValue(toDate);
    await expect(completions).toBeChecked();
    await expect(skipped).toBeChecked();
  } finally { release.resolve(); }

  const selected = () => {
    const params = new URL(page.url()).searchParams;
    return { from: params.get("from"), to: params.get("to"), types: params.getAll("type") };
  };
  const combined = { from: fromDate, to: toDate, types: ["skipped", "completions"] };
  await expect.poll(selected).toEqual(combined);
  const range = "3 Jan 2026 – 19 Oct 2026 · Completions, Skipped";
  await expect(filters).toHaveAccessibleDescription(range);
  await page.goBack();
  await expect(filters).toHaveAccessibleDescription("Unavailable target · Voided completions");
  await openFilters();
  await expect(voided).toBeChecked();
  await expect(from).toHaveValue("");
  await page.goForward();
  await expect.poll(selected).toEqual(combined);
  await expect(filters).toHaveAccessibleDescription(range);
  await openFilters();
  await expect(skipped).toBeChecked();
  await expect(completions).toBeChecked();
  await expect(voided).not.toBeChecked();
  await expect(from).toHaveValue(fromDate);
  await expect(to).toHaveValue(toDate);

  await filters.press("Space");
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  await expect(filters).toHaveAccessibleDescription(range);
  await page.getByRole("button", { name: "Clear filters", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/history$/);
  await expect(filters).toBeFocused();
  await expect(filters).toHaveAccessibleDescription("Completions, Skipped, Bookings");
  await expect(page.getByRole("button", { name: "Clear filters", exact: true })).toHaveCount(0);
  await openFilters();
  await expect(from).toHaveValue("");
  await expect(to).toHaveValue("");
  await expect(skipped).toBeChecked();
  await expect(completions).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Bookings", exact: true })).toBeChecked();
  await expect(voided).not.toBeChecked();
});
