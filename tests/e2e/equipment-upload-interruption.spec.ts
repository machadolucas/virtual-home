import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("equipment keeps the filed manual when its upload reply is lost, and retries preserve each role", async ({ page, context }, info) => {
  await context.setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const unitName = `Synthetic filter ${suffix}`;
  const file = { name: `Filter manual ${suffix}.pdf`, mimeType: "application/pdf", buffer: syntheticPdf([unitName]) };
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(unitName);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
  const unit = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(unit.getByRole("heading", { name: unitName, exact: true })).toBeVisible();
  const unitPath = new URL(page.url()).pathname;

  // Keep the initiating page from ever receiving a file ID. A second page can already see its link.
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let committed!: (reply: { id: string; equipmentFiling: string }) => void;
  const recorded = new Promise<{ id: string; equipmentFiling: string }>(resolve => { committed = resolve; });
  await page.route("**/api/upload", async route => {
    const saved = await route.fetch();
    committed(await saved.json());
    await hold;
    await route.abort().catch(() => {});
  });
  await unit.getByLabel("Choose a manual for this equipment").setInputFiles(file);
  const response = await recorded;
  try {
    expect(response.equipmentFiling).toBe("linked");
    const observer = await context.newPage();
    await observer.goto(unitPath);
    const other = observer.getByRole("dialog", { name: "Equipment", exact: true });
    await expect(other.getByRole("tabpanel", { name: "Overview" }).getByRole("link", { name: file.name, exact: true }))
      .toHaveAttribute("href", `/documents/${response.id}?fromEquipment=${unitPath.split("/").at(-1)}`);
    const closing = page.close();
    release();
    await closing;

    await other.getByRole("tab", { name: "Documents", exact: true }).click();
    const docs = other.getByRole("tabpanel", { name: "Documents" });
    const chooser = docs.getByLabel("Choose a manual, nameplate photo or other document");
    const rows = docs.getByRole("listitem").filter({ hasText: file.name });
    // The Document role coexists with Manual. Repeating Document reuses its link and existing file.
    for (let i = 0; i < 2; i++) {
      const reply = observer.waitForResponse(r => r.url().endsWith("/api/upload") && r.request().method() === "POST");
      await chooser.setInputFiles(file);
      expect(await (await reply).json()).toMatchObject({ id: response.id, deduped: true, equipmentFiling: "linked" });
      await expect(rows).toHaveCount(2);
    }
    await observer.reload();
    await expect(rows).toHaveCount(2);
    await expect(rows.getByText("Manual", { exact: true })).toHaveCount(1);
    await expect(rows.getByText("Document", { exact: true })).toHaveCount(1);
    await observer.close();
  } finally { release(); }
});

test("a missing equipment destination leaves the uploaded file recoverable in Documents", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/documents" });
  const name = `Recoverable file ${info.project.name} ${Date.now()}.pdf`;
  const file = { name, mimeType: "application/pdf", buffer: syntheticPdf([name]) };
  const upload = await page.request.post("/api/upload", {
    multipart: { file, equipmentId: "removed-fixture-unit", equipmentRole: "manual" },
  });
  expect(upload.status()).toBe(201);
  const body = await upload.json();
  expect(body.equipmentFiling).toBe("equipment_missing");
  await page.goto(`/documents/${body.id}`);
  const document = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(document.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(document.getByText("Link to equipment or project", { exact: true })).toBeVisible();
  const mismatch = await page.request.post("/api/upload", {
    headers: { "x-vh-equipment-account": "different-synthetic-member" },
    multipart: { file, equipmentId: "removed-fixture-unit", equipmentRole: "manual" },
  });
  expect(mismatch.status()).toBe(403);
});
