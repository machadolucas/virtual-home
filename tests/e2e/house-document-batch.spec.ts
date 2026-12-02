import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { loggedIn, login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("file a drawing pack once, reopening a classified duplicate and retrying only unfinished files under the selecting account", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  const marker = `Pack-${info.project.name}-${Date.now()}`;
  const pdf = (name: string) => ({
    name: `${marker}-${name}.pdf`, mimeType: "application/pdf", buffer: syntheticPdf([`${marker} ${name}`]),
  });
  const original = pdf("scan");
  const duplicate = { ...original, name: `${marker}-copied-drawing.pdf` };
  const lost = pdf("plumbing");
  const delayed = pdf("wiring");
  const last = pdf("heating");
  const savedTitle = `Ground floor plan ${marker}`;
  const filtered = "/documents?q=NoMatchingDrawingsHere&category=house";
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: filtered });
  const chooser = page.getByLabel("Choose house document", { exact: true });
  await chooser.setInputFiles(original);
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(reader.getByRole("heading", { name: original.name, exact: true })).toBeVisible();
  const originalPath = new URL(page.url()).pathname;
  await reader.getByRole("button", { name: "Edit document details", exact: true }).click();
  await reader.getByLabel("Title", { exact: true }).fill(savedTitle);
  await reader.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(reader.getByRole("heading", { name: savedTitle, exact: true })).toBeVisible();
  const type = reader.getByRole("combobox", { name: "House document type", exact: true });
  await type.click();
  await page.getByRole("option", { name: "Floor plan", exact: true }).click();
  await expect(type).toContainText("Floor plan");
  await reader.getByRole("button", { name: "Back to document results", exact: true }).click();
  await expect(page).toHaveURL(filtered);

  const drawingType = page.getByRole("combobox", { name: "Drawing type", exact: true });
  await drawingType.selectOption({ label: "Electrical diagram" });
  await expect(page).toHaveURL(url => url.searchParams.get("drawing") === "electrical");
  await expect(page.getByRole("button", { name: "Upload electrical diagrams", exact: true })).toBeVisible();

  const other = await loggedIn(browser, "marja");
  const attempts: string[] = [];
  const committedIds: string[] = [];
  let refuseAccount = false;
  let loseReply = true;
  await page.route("**/api/upload", async route => {
    const request = route.request();
    const name = request.postDataBuffer()?.toString("latin1").match(/filename="([^"]+)"/)?.[1];
    if (!name) throw new Error("Missing multipart filename");
    attempts.push(name);
    // Only change the upload request's browser identity. SessionBoundary can otherwise replace the
    // whole test page on its independent polling interval while this race is under examination.
    const response = refuseAccount
      ? await other.context.request.post("/api/upload", {
        data: request.postDataBuffer()!,
        headers: {
          "content-type": request.headers()["content-type"]!,
          "x-vh-house-document-account": request.headers()["x-vh-house-document-account"]!,
        },
      })
      : await route.fetch();
    if (refuseAccount) {
      expect(response.status()).toBe(403);
      expect(await response.json()).toMatchObject({ error: "house_document_account_changed" });
    } else {
      expect(response.ok()).toBe(true);
      const uploaded = await response.json();
      expect(uploaded.houseDocumentType).toBe(name === duplicate.name ? "floor_plan" : "electrical");
      if (name === duplicate.name) expect(uploaded).toMatchObject({ deduped: true, title: savedTitle });
      if (name === lost.name) {
        committedIds.push(uploaded.id);
        if (loseReply) {
          loseReply = false;
          refuseAccount = true;
          return route.abort();
        }
      }
    }
    await route.fulfill({ response });
  });

  await chooser.setInputFiles([duplicate, lost, delayed, last]);
  const results = page.getByRole("region", { name: "House document uploads" });
  const retry = results.getByRole("button", { name: "Retry remaining files" });
  const row = (name: string) => results.getByRole("listitem").filter({ hasText: name });
  await expect(retry).toBeVisible();
  await expect(results.getByRole("status")).toHaveText("1 of 4 files filed");
  await drawingType.selectOption({ label: "Plumbing diagram" });
  await expect(page).toHaveURL(url => url.searchParams.get("drawing") === "plumbing");
  await expect(retry).toBeVisible();
  await drawingType.selectOption({ label: "All drawing types" });
  await expect(page).toHaveURL(filtered);
  await expect(row(duplicate.name).getByRole("link", { name: savedTitle, exact: true })).toHaveAttribute("href", originalPath);
  await expect(row(duplicate.name)).toContainText("Already filed as Floor plan");
  await expect(row(lost.name)).toContainText("Upload not confirmed");
  await expect(row(delayed.name)).toContainText("Sign back into the account");
  await expect(row(last.name)).toContainText("Waiting");
  expect(attempts).toEqual([duplicate.name, lost.name, delayed.name]);
  await retry.click();
  await expect(row(lost.name)).toContainText("Sign back into the account");
  expect(attempts).toEqual([duplicate.name, lost.name, delayed.name, lost.name]);

  refuseAccount = false;
  // Two synchronous activations before React can disable the control must share one attempt.
  await retry.evaluate(button => {
    if (!(button instanceof HTMLButtonElement)) throw new Error("Missing retry button");
    button.click();
    button.click();
  });
  await expect(results.getByRole("status")).toHaveText("4 of 4 files filed");
  await expect(results.getByRole("link")).toHaveCount(4);
  expect(attempts).toEqual([duplicate.name, lost.name, delayed.name, lost.name, lost.name, delayed.name, last.name]);
  await other.context.close();
  expect(committedIds).toHaveLength(2);
  expect(committedIds[1]).toBe(committedIds[0]);
  await expect(page).toHaveURL(filtered);
  await expect(page.getByRole("heading", { name: "No matching house documents" })).toBeVisible();
  await row(duplicate.name).getByRole("link").click();
  await expect(page).toHaveURL(originalPath);
  await expect(reader.getByRole("heading", { name: savedTitle, exact: true })).toBeVisible();
  await expect(type).toContainText("Floor plan");

  await page.goto(`/documents?category=house&q=${marker}`);
  await expect(page.getByText("4 house documents", { exact: true })).toBeVisible();
  const savedFloorPlan = page.getByRole("link", { name: new RegExp(savedTitle) });
  await expect(savedFloorPlan).toHaveCount(1);
  await drawingType.selectOption({ label: "Electrical diagram" });
  await expect(page.getByText("3 house documents", { exact: true })).toBeVisible();
  await expect(savedFloorPlan).toHaveCount(0);
});
