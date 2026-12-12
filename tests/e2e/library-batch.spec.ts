import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("drop a set of manuals, pause between files, then recover a lost response without filing a second copy", async ({ page }, info) => {
  const marker = `Guides-${info.project.name}-${Date.now()}`;
  const files = ["pump", "heater", "garden"].map(subject => ({
    name: `${marker}-${subject}.pdf`, bytes: Array.from(syntheticPdf([`${marker} ${subject}`])),
  }));
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents?category=manuals" });
  const queued = page.getByRole("region", { name: "Manual uploads" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const attempts: string[] = [];
  let loseReply = true;
  await page.route("**/api/upload", async route => {
    const req = route.request();
    expect(req.headers()["x-vh-document-account"]).toBeTruthy();
    const name = req.postDataBuffer()?.toString("latin1").match(/filename="([^"]+)"/)?.[1];
    if (!name) throw new Error("Missing multipart filename");
    attempts.push(name);
    if (attempts.length === 1) await gate;
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    if (name === files[1]!.name && loseReply) {
      loseReply = false;
      return route.abort();
    }
    await route.fulfill({ response });
  });
  const drop = page.getByRole("group", { name: "Add manuals" });
  await drop.evaluate((target, payload) => {
    const transfer = new DataTransfer();
    for (const { name, bytes } of payload) transfer.items.add(new File([new Uint8Array(bytes)], name, { type: "application/pdf" }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, files);
  try {
    await queued.getByRole("button", { name: "Pause after this file" }).click();
  } finally { release(); }
  await expect(queued.getByRole("status")).toHaveText("1 of 3 files filed");
  expect(attempts).toEqual([files[0]!.name]);
  await queued.getByRole("button", { name: "Resume uploads" }).click();
  await expect(queued.getByText("Upload not confirmed.", { exact: false })).toBeVisible();
  await queued.getByRole("button", { name: "Retry remaining files" }).click();
  await expect(queued.getByRole("status")).toHaveText("3 of 3 files filed");
  await expect(queued.getByText("Existing file reused")).toHaveCount(1);
  expect(attempts).toEqual([...files.map(file => file.name), files[1]!.name]);
  await page.goto(`/documents?category=manuals&q=${marker}`);
  await expect(page.getByText("3 manuals", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: new RegExp(files[0]!.name) }).click();
  await expect(page.getByRole("dialog", { name: "Document", exact: true })).toBeVisible();
});

test("select a mixed batch from All documents and keep successful files when another is rejected", async ({ page }, info) => {
  const marker = `Plans-${info.project.name}-${Date.now()}`;
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const pdf = { name: marker+".pdf", buffer: syntheticPdf([marker]), mimeType: "application/pdf" };
  const chooser = page.getByLabel("Choose document", { exact: true });
  await chooser.setInputFiles([{ ...pdf, name: "invalid.pdf", buffer: Buffer.from("Not a PDF") }, pdf]);
  const summary = page.getByRole("region", { name: "Document uploads" });
  await expect(summary.getByRole("status")).toHaveText("1 of 2 files filed");
  await expect(summary.getByRole("link", { name: pdf.name })).toBeVisible();
  await expect(summary.getByText("invalid.pdf")).toBeVisible();
  await summary.getByRole("button", { name: "Dismiss results" }).click();
  await expect(page.getByRole("button", { name: "New service record" })).toBeEnabled();
  await page.goto(`/documents?category=manuals&q=${marker}`);
  await expect(page.getByRole("heading", { name: "No matching manuals" })).toBeVisible();
});
