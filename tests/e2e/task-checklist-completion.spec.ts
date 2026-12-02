import { expect, test } from "@playwright/test";
import { login, nextClientIp, openContext } from "./fixtures";
import { openGaugeTask } from "./helpers/procedureTask";

test.use({ serviceWorkers: "block" });

test("record work saves the collapsed reading and confirms the same receipt after a lost reply", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.route("**/api/events?view=activity", route => route.abort());
  const title = `Gauge receipt ${info.project.name} ${Date.now()}`;
  const path = await openGaugeTask(page, title);
  await page.goto("/today?queue=attention");
  const main = page.getByRole("main");
  await main.getByRole("link", { name: title, exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const first = task.getByRole("button", { name: /^Check the gauge/ });
  await task.getByRole("spinbutton", { name: "Gauge value" }).fill("42.5");
  await task.getByRole("button", { name: /^Check the cover/ }).press("Enter");
  await expect(first).toHaveAttribute("aria-expanded", "false");
  await task.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await main.getByRole("link", { name: `Record work for ${title}`, exact: true }).press("Enter");
  const form = page.getByRole("dialog", { name: "Record work" });
  await expect(form.getByRole("region", { name: "Checklist readings" })).toContainText("42.5");
  const sent: string[] = [];
  await page.route(url => url.pathname === path, async route => {
    const req = route.request();
    if (req.method() !== "POST" || !req.headers()["next-action"]) return route.continue();
    sent.push(req.postData() ?? "");
    if (sent.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await form.getByRole("button", { name: "Record completion", exact: true }).press("Enter");
  await expect(form.getByRole("alert")).toContainText("connection was interrupted");
  await form.getByRole("button", { name: "Confirm previous submission" }).press("Enter");
  await expect(task.getByRole("heading", { name: "Recorded work" })).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);
  await page.reload();
  await expect(task.getByText("42.5", { exact: true })).toBeVisible();
  await expect(task.getByRole("checkbox", { name: "Gauge", exact: true })).not.toBeChecked();
});

test("an invalid reading or another device’s edit stays recoverable before the task closes", async ({ page, browser }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.route("**/api/events?view=activity", route => route.abort());
  const path = await openGaugeTask(page, `Gauge conflict ${info.project.name} ${Date.now()}`);
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  const reading = task.getByRole("spinbutton", { name: "Gauge value" });
  const form = page.getByRole("dialog", { name: "Record work" });
  const complete = task.getByRole("button", { name: "Complete…", exact: true });
  const record = form.getByRole("button", { name: "Record completion", exact: true });
  await reading.press("-");
  await task.getByRole("button", { name: /^Check the cover/ }).press("Enter");
  await complete.press("Enter");
  await expect(form.getByText("Enter a valid number.", { exact: false })).toBeVisible();
  await expect(record).toBeDisabled();
  await form.getByRole("button", { name: "Review Gauge" }).press("Enter");
  await expect(reading).toBeFocused();
  await reading.fill("21");
  const context = await openContext(browser);
  try {
    const peer = await context.newPage();
    await login(peer, "marja", { next: path });
    const peerTask = peer.getByRole("dialog", { name: "Task", exact: true });
    await peerTask.getByRole("spinbutton", { name: "Gauge value" }).fill("23");
    const tick = peerTask.getByRole("checkbox", { name: "Gauge", exact: true });
    await tick.click();
    await expect(tick).toBeChecked();
    await complete.press("Enter");
    await record.press("Enter");
    await expect(form.getByRole("alert")).toContainText("Currently saved · 23");
    await expect(record).toBeDisabled();
    await peer.reload();
    await expect(peerTask.getByRole("spinbutton", { name: "Gauge value" })).toHaveValue("23");
    await form.getByRole("button", { name: "Keep my reading" }).press("Enter");
    await record.press("Enter");
    await expect(task.getByRole("heading", { name: "Recorded work" })).toBeVisible();
    await peer.reload();
    await expect(peerTask.getByText("21", { exact: true })).toBeVisible();
    await expect(tick).toBeChecked();
  } finally {
    await context.close();
  }
});
