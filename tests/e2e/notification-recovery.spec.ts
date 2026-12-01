import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("notification lists retry and resume their own queries", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium notification recovery fixture.");
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.clock.install();
  let pageStalled = true;
  let unavailable = false;
  let seenUnavailable = false;
  let revision = 1;
  const requests = { page: 0, bell: 0 };
  await page.route(/\/api\/notifications\?/, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const limit = Number(query.get("limit"));
    const surface = limit === 8 ? "bell" : "page";
    const includeAcknowledged = query.get("includeAcknowledged") === "1";
    requests[surface]++;
    if (surface === "page" && pageStalled) return;
    if (unavailable || (includeAcknowledged && seenUnavailable)) {
      await route.fulfill({ status: 503, json: { error: "synthetic_unavailable" } });
      return;
    }
    await route.fulfill({ json: {
      alerts: [{ id: `${surface}-fixture`, title: `${surface} alert ${revision}`, severity: "warning", body: "Synthetic alert", href: "/today",
        lastSeenAtMs: 1, acknowledgedAtMs: null }],
      unseen: 1, pending: 0, liveIssue: null, nowMs: 1, total: 1, page: 1, pages: 1, limit,
      timezone: "Europe/Helsinki", includeAcknowledged, hasPrevious: false, hasNext: false,
    } });
  });
  await login(page, "lucas", { next: "/notifications" });
  const main = page.getByRole("main");
  await expect.poll(() => requests.page).toBeGreaterThan(0);
  await page.clock.fastForward(10_500);
  await expect(main.getByRole("status")).toHaveText("Could not load notifications.");
  const retryPage = main.getByRole("button", { name: "Retry notifications" });
  pageStalled = false;
  await retryPage.click();
  await expect(main.getByRole("link", { name: "page alert 1" })).toBeVisible();

  await page.getByRole("button", { name: /^Notifications,/ }).click();
  const bell = page.getByRole("dialog", { name: "Notifications" });
  await expect(bell.getByRole("link", { name: "bell alert 1" })).toBeVisible();
  unavailable = true;
  // The existing successful acknowledgment dispatches this invalidation to page and bell.
  await page.evaluate(() => window.dispatchEvent(new Event("vh:notifications")));
  await page.clock.fastForward(1_100);
  await expect(bell.getByRole("status")).toHaveText(/Showing the last available information/);
  await expect(bell.getByRole("link", { name: "bell alert 1" })).toBeVisible();
  unavailable = false;
  revision = 2;
  await bell.getByRole("button", { name: "Retry notifications" }).click();
  await expect(bell.getByRole("link", { name: "bell alert 2" })).toBeVisible();
  await bell.getByRole("button", { name: "Close", exact: true }).click();

  await expect(main.getByRole("status")).toHaveText(/Showing the last available information/);
  await expect(main.getByRole("link", { name: "page alert 1" })).toBeVisible();
  seenUnavailable = true;
  await main.getByRole("link", { name: "All open alerts", exact: true }).click();
  await expect(main.getByRole("status")).toHaveText("Could not load notifications.");
  await expect(main.getByRole("link", { name: "page alert 1" })).toHaveCount(0);

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("vh:notifications"));
  });
  const hiddenCounts = { ...requests };
  await page.clock.fastForward(31_000);
  expect(requests).toEqual(hiddenCounts);
  seenUnavailable = false;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(main.getByRole("link", { name: "page alert 2" })).toBeVisible();

  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    window.dispatchEvent(new Event("offline"));
  });
  await expect(main.getByRole("status")).toHaveText(/Showing the last available information/);
  const offlineCounts = { ...requests };
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("vh:notifications"));
  });
  await page.clock.fastForward(31_000);
  expect(requests).toEqual(offlineCounts);
  revision = 3;
  await retryPage.click();
  await expect(main.getByRole("link", { name: "page alert 3" })).toBeVisible();
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);
  expect(requests).toEqual({ page: offlineCounts.page + 1, bell: offlineCounts.bell });
  await expect(retryPage).toHaveCount(0);

  revision = 4;
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    window.dispatchEvent(new Event("online"));
  });
  await expect(main.getByRole("link", { name: "page alert 4" })).toBeVisible();
  await expect(retryPage).toHaveCount(0);
});
