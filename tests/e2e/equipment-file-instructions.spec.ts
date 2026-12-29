import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test("open one manual's published steps from either unit sharing that file", async ({ page }, info) => {
  test.setTimeout(90_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const first = `North pump ${suffix}`, second = `South pump ${suffix}`;
  const filename = `Pump guide ${suffix}.pdf`, title = `Wash the strainer ${suffix}`;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  await create.getByRole("textbox", { name: /^Name/ }).fill(first);
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  const overview = equipment.getByRole("tabpanel", { name: "Overview" });
  await overview.getByLabel("Choose a manual for this equipment").setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename, "Rinse the removable strainer."]),
  });
  await overview.getByRole("link", { name: filename, exact: true }).press("Enter");
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  await file.getByText("Link to equipment or project", { exact: true }).press("Enter");
  await file.getByRole("button", { name: "Add new equipment", exact: true }).click();
  const secondForm = file.getByRole("form", { name: "New equipment for this file" });
  await secondForm.getByLabel(/^Equipment name/).fill(second);
  await secondForm.getByRole("button", { name: "Add equipment and link file", exact: true }).press("Enter");
  const linked = file.getByRole("region", { name: "Linked records" });
  await expect(linked.getByRole("link", { name: second, exact: true })).toBeVisible();
  await file.getByRole("button", { name: "Next", exact: true }).press("Enter");
  await expect(file.getByText("Page 2 / 2", { exact: true })).toBeVisible();
  const from = "Create instructions from this page";
  await file.getByRole("button", { name: from }).click();
  const author = page.getByRole("dialog", { name: from, exact: true });
  await author.getByLabel(/^Title/).fill(title);
  await author.getByRole("textbox", { name: "Steps", exact: true }).fill("Rinse the removable strainer.");
  await author.getByRole("button", { name: "Save instructions", exact: true }).press("Enter");
  const instructions = page.getByRole("dialog", { name: "Procedure", exact: true });
  const citation = instructions.getByRole("link", { name: `Open file for ${filename}`, exact: true });
  await expect(citation).toBeVisible();
  const published = new URL(page.url()).pathname;
  for (const name of [first, second]) {
    await citation.press("Enter");
    await linked.getByRole("link", { name, exact: true }).press("Enter");
    const shared = overview.getByRole("list", { name: "Instructions from linked files" });
    await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(shared.getByText(`${filename} · page 2`, { exact: true })).toBeVisible();
    const steps = shared.getByRole("link", { name: title, exact: true });
    const equipmentId = new URL(page.url()).pathname.split("/").at(-1)!;
    await expect(steps).toHaveAttribute("href", `${published}?fromEquipment=${encodeURIComponent(equipmentId)}`);
    await steps.press("Enter");
    await expect(instructions.getByText(/1\s*Rinse the removable strainer\.$/)).toBeVisible();
  }
});
