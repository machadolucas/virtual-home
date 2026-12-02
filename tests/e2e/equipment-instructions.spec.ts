import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test("write fileless instructions and retrieve the draft and published steps from the unit", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const suffix = `${info.project.name} ${Date.now()}`;
  const name = `Fixture hand pump ${suffix}`;
  const title = `Clean the hand pump ${suffix}`;
  const createEquipment = page.getByRole("dialog", { name: "New equipment", exact: true });
  await createEquipment.getByRole("textbox", { name: /^Name/ }).fill(name);
  await createEquipment.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const overview = page.getByRole("dialog", { name: "Equipment", exact: true }).getByRole("tabpanel", { name: "Overview" });
  await overview.getByRole("button", { name: "Write instructions", exact: true }).press("Enter");
  const creator = page.getByRole("dialog", { name: "Write instructions", exact: true });
  await expect(creator).toHaveAccessibleDescription(`For ${name}`);
  await creator.getByLabel(/^Title/).fill(title);
  await creator.getByRole("button", { name: "Save draft", exact: true }).click({ timeout: 2_500 });

  const procedure = page.getByRole("dialog", { name: "Procedure", exact: true });
  const unitLink = procedure.getByRole("link", { name, exact: true });
  await unitLink.press("Enter");
  const entries = overview.getByRole("list", { name: "Instructions for this equipment" });
  await expect(entries.getByText("Draft", { exact: true })).toBeVisible();
  await entries.getByRole("link", { name: title, exact: true }).press("Enter");
  await procedure.getByRole("button", { name: "Add a step", exact: true }).press("Enter");
  const step = "Rinse the removable strainer";
  await procedure.getByRole("textbox", { name: "Step 1 title", exact: true }).fill(step);
  await procedure.getByRole("button", { name: "Save procedure", exact: true }).press("Enter");
  await expect(procedure.getByRole("button", { name: "Edit procedure", exact: true })).toBeVisible();
  await unitLink.press("Enter");
  await expect(entries.getByText("Published · v1", { exact: true })).toBeVisible();
  await entries.getByRole("link", { name: title, exact: true }).press("Enter");
  await expect(procedure.getByRole("button", { name: "Edit procedure", exact: true })).toBeVisible();
  await expect(procedure.getByText(new RegExp(`1\\s*${step}$`))).toBeVisible();
});
