import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { localDateOf } from "@/domain/time";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

async function syntheticPhoto(name: string) {
  const background = "#" + createHash("sha256").update(name).digest("hex").slice(0, 6);
  return { name, mimeType: "image/png",
    buffer: await sharp({ create: { width: 24, height: 24, channels: 4, background } }).png().toBuffer() };
}

test("a member resumes two distinct check photos from Today and reads them in the closed task", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/procedures" });
  const title = `Photograph the filter ${info.project.name} ${Date.now()}`;
  await page.getByRole("button", { name: "New procedure", exact: true }).click();
  await page.getByRole("dialog").getByLabel(/^Title/).fill(title);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await page.getByRole("button", { name: "Add a step", exact: true }).click();
  await page.getByLabel("Step 1 title", { exact: true }).fill("Clean the filter");
  const checks = ["Before cleaning", "After cleaning"];
  for (const [index, label] of checks.entries()) {
    await page.getByRole("button", { name: "Add a check", exact: true }).first().click();
    const item = `Checks for step 1 item ${index + 1}`;
    await page.getByLabel(item, { exact: true }).fill(label);
    await page.getByRole("combobox", { name: "Value required for " + item, exact: true }).click();
    await page.getByRole("option", { name: "A photo", exact: true }).click();
  }
  await page.getByRole("button", { name: "Save procedure", exact: true }).click();
  await page.getByRole("link", { name: "Start a task with these instructions" }).click();
  const draft = page.getByRole("dialog", { name: "Add work from " + title, exact: true });
  await draft.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await draft.getByLabel(/^Due date/).fill(localDateOf(Date.now(), "Europe/Helsinki"));
  await draft.getByRole("button", { name: "Create task", exact: true }).click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task).toBeVisible();
  const taskPath = new URL(page.url()).pathname;
  await page.goto("/today?queue=attention");
  const taskLink = page.getByRole("link", { name: title, exact: true });
  await taskLink.press("Enter");
  const before = task.getByRole("listitem", { name: "Before cleaning", exact: true });
  const after = task.getByRole("listitem", { name: "After cleaning", exact: true });
  await expect(before.getByRole("checkbox")).toBeDisabled();

  const first = await syntheticPhoto(title + " before.png");
  const second = await syntheticPhoto(title + " after.png");
  let linkAttempts = 0;
  await page.route(taskPath, async route => {
    const req = route.request();
    if (req.method() === "POST" && req.headers()["next-action"] && req.postData()?.includes('"check":')) {
      if (++linkAttempts === 1) {
        expect((await route.fetch()).ok()).toBe(true);
        return route.abort();
      }
    }
    return route.continue();
  });
  await before.getByLabel("Take or choose a photo for Before cleaning", { exact: true }).setInputFiles(first);
  await before.getByRole("button", { name: "Retry attaching photo", exact: true }).click();
  await expect(before.getByRole("checkbox")).toBeChecked();
  await expect(before.getByRole("status")).toHaveText("Photo saved for Before cleaning.");
  const firstLink = before.getByRole("link", { name: first.name, exact: true });
  await expect(firstLink).toHaveAttribute("href", /\/documents\//);
  await expect(firstLink.locator("img")).toHaveAttribute("src", /\?v=thumb$/);
  expect(linkAttempts).toBe(2);

  await task.getByLabel("Take or choose a photo", { exact: true }).setInputFiles(second);
  await after.locator("summary").filter({ hasText: "Choose a task photo" }).press("Enter");
  await after.getByRole("button", { name: "Use " + second.name, exact: true }).click();
  const secondLink = after.getByRole("link", { name: second.name, exact: true });
  await expect(secondLink).toHaveAttribute("href", /\/documents\//);
  const a = await firstLink.getAttribute("href"), b = await secondLink.getAttribute("href");
  expect(a).not.toBe(b);
  await task.getByRole("button", { name: "Detach " + first.name, exact: true }).click();
  await expect(task.getByRole("alert")).toContainText("“Before cleaning” uses this photo");
  await task.getByRole("button", { name: "Close", exact: true }).click();
  await taskLink.press("Enter");
  await expect(firstLink).toHaveAttribute("href", a!);
  await expect(secondLink).toHaveAttribute("href", b!);
  await expect(after.getByRole("checkbox")).toBeChecked();

  await task.getByRole("button", { name: "Step done", exact: true }).click();
  await task.getByRole("button", { name: "Complete…", exact: true }).click();
  const completion = page.getByRole("dialog", { name: "Record work", exact: true });
  await completion.getByRole("button", { name: "Record completion", exact: true }).click();
  await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toBeVisible();
  await expect(before.getByRole("checkbox")).toBeDisabled();
  await expect(after.getByRole("checkbox")).toBeDisabled();
  await expect(firstLink).toHaveAttribute("href", a!);
  await expect(secondLink).toHaveAttribute("href", b!);
  await expect(task.getByRole("button", { name: "Clear photo from check", exact: true })).toHaveCount(0);
});
