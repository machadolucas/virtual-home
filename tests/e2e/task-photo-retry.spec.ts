import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { loggedIn, login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("a task photo survives a lost upload receipt and keeps retries with its original account", async ({ page, browser }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "lucas", { next: "/plans/new" });
  await page.getByLabel(/^What needs doing/).fill(`Photo retry fixture ${Date.now()}`);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill("2026-09-13");
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await expect(page).toHaveURL(/\/plans\/[0-9a-f-]+$/);
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true })
    .locator('a[href^="/tasks/"]:visible').first().click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task).toBeVisible();
  const taskPath = new URL(page.url()).pathname;
  const input = task.getByLabel("Take or choose a photo", { exact: true });

  const name = `Synthetic task photo ${test.info().project.name} ${Date.now()}.png`;
  const background = `#${createHash("sha256").update(name).digest("hex").slice(0, 6)}`;
  const file = {
    name,
    mimeType: "image/png",
    buffer: await sharp({ create: { width: 24, height: 24, channels: 4, background } }).png().toBuffer(),
  };
  const uploadIds: string[] = [];
  let rejectedUploads = 0;
  let linkAttempts = 0;
  let interruptUpload = false;
  await page.route("/api/upload", async (route) => {
    if (interruptUpload) return route.abort();
    const response = await route.fetch();
    if (response.status() === 403) {
      expect(await response.json()).toMatchObject({ error: "photo_account_changed" });
      rejectedUploads += 1;
      return route.fulfill({ response });
    }
    expect(response.ok()).toBe(true);
    uploadIds.push((await response.json()).id as string);
    if (uploadIds.length === 1) return route.abort();
    return route.fulfill({ response });
  });
  await page.route(taskPath, async (route) => {
    const request = route.request();
    if (request.method() === "POST" && request.headers()["next-action"]) {
      linkAttempts += 1;
      if (linkAttempts === 1) return route.abort();
    }
    return route.continue();
  });

  await input.setInputFiles(file);
  await expect(task.getByRole("alert")).toContainText("before the upload was confirmed");
  const originalCookies = await page.context().cookies();
  const other = await loggedIn(browser, "marja");
  const otherCookies = await other.context.cookies();
  await other.context.close();
  // A second tab signing in can replace the cookie while this task's draft stays mounted.
  await page.context().addCookies(otherCookies);
  await task.getByRole("button", { name: "Retry upload", exact: true }).click();
  await expect(task.getByRole("alert")).toContainText("Sign back into the original account");
  expect(rejectedUploads).toBe(1);
  expect(linkAttempts).toBe(0);
  await page.context().addCookies(originalCookies);

  await task.getByRole("button", { name: "Retry upload", exact: true }).click();
  await expect(task.getByRole("alert")).toContainText("before the attachment was confirmed");
  expect(new Set(uploadIds).size).toBe(1);
  expect(uploadIds).toHaveLength(2);
  expect(linkAttempts).toBe(1);

  await task.getByRole("button", { name: "Close", exact: true }).click();
  await expect(task).toBeHidden();
  const draft = page.getByText("1 unsaved draft", { exact: true });
  await draft.click();
  await page.getByRole("link", { name: "Task", exact: true }).click();
  const retryLink = task.getByRole("button", { name: "Retry attaching photo", exact: true });
  await page.context().addCookies(otherCookies);
  await retryLink.click();
  await expect(task.getByRole("alert")).toContainText("Sign back into the original account");
  await expect(task.getByRole("link", { name: file.name, exact: true })).toHaveCount(0);
  await page.context().addCookies(originalCookies);
  await retryLink.click();
  await expect(task.getByRole("link", { name: file.name, exact: true })).toHaveCount(1);
  expect(linkAttempts).toBe(3);
  expect(uploadIds).toHaveLength(2);

  interruptUpload = true;
  await input.setInputFiles({ ...file, name: "Discard this synthetic photo.png" });
  await expect(task.getByRole("button", { name: "Retry upload", exact: true })).toBeVisible();
  await task.getByRole("button", { name: "Discard photo draft", exact: true }).click();
  await expect(task.getByRole("button", { name: "Add a photo", exact: true })).toBeEnabled();
  await task.getByRole("button", { name: "Close", exact: true }).click();
  await expect(draft).toHaveCount(0);
});
