import { expect, test, type Page } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

function equipmentEditor(page: Page) {
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  const textbox = (name: string) => record.getByRole("textbox", { name, exact: true });
  return {
    record,
    edit: record.getByRole("button", { name: "Edit details", exact: true }),
    save: record.getByRole("group", { name: "Equipment form actions", exact: true })
      .getByRole("button", { name: "Save changes", exact: true }),
    title: record.getByRole("textbox", { name: /^Name/ }),
    model: textbox("Model"), serial: textbox("Serial number"),
    manufacturer: textbox("Manufacturer"), productCode: textbox("Product code"),
  };
}

test("an ordinary edit preserves a peer’s identifiers and can keep a newer model while clearing the serial", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment" });
  await page.getByRole("link", { name: "Add equipment", exact: true }).press("Enter");
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  const name = `Identifier review pump ${info.project.name} ${Date.now()}`;
  await create.getByRole("textbox", { name: /^Name/ }).fill(name);
  await create.locator("summary", { hasText: "Additional details" }).press("Enter");
  await create.getByRole("textbox", { name: "Model", exact: true }).fill("M-01");
  await create.getByRole("textbox", { name: "Serial number", exact: true }).fill("001-O");
  await create.getByRole("button", { name: "Add the equipment", exact: true }).press("Enter");
  const member = equipmentEditor(page);
  await expect(member.record.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page).toHaveURL(url => /^\/equipment\/[^/]+$/.test(url.pathname) && url.pathname !== "/equipment/new");
  const path = new URL(page.url()).pathname;
  await member.edit.press("Enter");
  await expect(member.model).toHaveValue("M-01");
  await expect(member.serial).toHaveValue("001-O");
  await member.manufacturer.fill("Fixture works");

  const otherContext = await browser.newContext({
    baseURL: new URL(page.url()).origin, serviceWorkers: "block",
    extraHTTPHeaders: { "x-forwarded-for": nextClientIp() },
  });
  try {
    const otherPage = await otherContext.newPage();
    await login(otherPage, "lucas", { next: path });
    const peer = equipmentEditor(otherPage);
    async function peerSaves(model: string, serial: string, title: string) {
      await otherPage.bringToFront();
      await peer.edit.press("Enter");
      await peer.title.fill(title);
      await peer.model.fill(model);
      await peer.serial.fill(serial);
      await peer.save.press("Enter");
      await expect(peer.edit).toBeVisible();
    }

    await peerSaves("M-02", "002-I", name + " East");
    await page.bringToFront();
    await expect(member.manufacturer).toHaveValue("Fixture works");
    await member.save.press("Enter");
    await expect(member.edit).toBeVisible();
    await page.reload();
    await member.edit.press("Enter");
    await expect(member.manufacturer).toHaveValue("Fixture works");
    await expect(member.title).toHaveValue(name + " East");
    await expect(member.model).toHaveValue("M-02");
    await expect(member.serial).toHaveValue("002-I");

    await member.title.fill("My fixture");
    await member.model.fill("My model");
    await member.serial.fill("");
    await member.productCode.fill("Keep my product code");
    await otherPage.reload();
    await peerSaves("M-03", "003-O", name + " West");
    await page.bringToFront();
    await member.save.press("Enter");
    await expect(member.title).toHaveValue("My fixture");
    await expect(member.save).toBeDisabled();
    await member.record.getByRole("button", { name: "Use saved name", exact: true }).press("Enter");
    await expect(member.title).toHaveValue(name + " West");
    await member.save.press("Enter");
    await expect(member.record.getByText("Saved model · M-03", { exact: true })).toBeVisible();
    await expect(member.record.getByText("Saved serial number · 003-O", { exact: true })).toBeVisible();
    await expect(member.model).toHaveValue("My model");
    await expect(member.serial).toBeEmpty();
    await expect(member.productCode).toHaveValue("Keep my product code");
    await expect(member.save).toBeDisabled();

    await member.record.getByRole("button", { name: "Keep saved model", exact: true }).press("Enter");
    await expect(member.model).toHaveValue("M-03");
    await expect(member.save).toBeDisabled();
    await member.record.getByRole("button", { name: "Clear serial number", exact: true }).press("Enter");
    await expect(member.save).toBeEnabled();
    await member.save.press("Enter");
    await expect(member.edit).toBeVisible();

    await otherPage.bringToFront();
    await otherPage.reload();
    await peer.edit.press("Enter");
    await expect(peer.title).toHaveValue(name + " West");
    await expect(peer.model).toHaveValue("M-03");
    await expect(peer.serial).toBeEmpty();
    await expect(peer.productCode).toHaveValue("Keep my product code");
    await expect(peer.manufacturer).toHaveValue("Fixture works");
  } finally {
    await otherContext.close();
  }
});
