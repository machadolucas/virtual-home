import { expect, test } from "@playwright/test";
import { syntheticPdf } from "../helpers/pdf";
import { loggedIn, login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("review matching units by room, then confirm a shared manual once without losing the title draft", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const suffix = info.project.name + " " + Date.now();
  const model = "Fixture-" + suffix;
  const name = "Filter " + suffix;
  const create = page.getByRole("dialog", { name: "New equipment", exact: true });
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  for (const [index, unitName] of [name, name, "Original " + name].entries()) {
    if (index) await page.goto("/equipment/new");
    await create.getByRole("textbox", { name: /^Name/ }).fill(unitName);
    await create.getByRole("combobox", { name: "Location", exact: true }).click();
    await page.getByRole("option", { name: index === 1 ? /^Room B(?:\s|$)/ : /^Room A(?:\s|$)/ }).click();
    await create.getByText(/Additional details/).press("Enter");
    await create.getByRole("textbox", { name: "Manufacturer", exact: true }).fill("Demo");
    await create.getByRole("textbox", { name: "Model", exact: true }).fill(model);
    await create.getByRole("button", { name: "Add the equipment", exact: true }).click();
    await expect(equipment.getByRole("heading", { name: unitName, exact: true })).toBeVisible();
  }
  const filename = "Guide " + suffix + ".pdf";
  await equipment.getByLabel("Choose a manual for this equipment").setInputFiles({
    name: filename, mimeType: "application/pdf", buffer: syntheticPdf([filename, "Clean the filter every three weeks."]),
  });
  await equipment.getByRole("link", { name: filename, exact: true }).press("Enter");
  const file = page.getByRole("dialog", { name: "Document", exact: true });
  const share = file.getByRole("region", { name: "Share this manual" });
  const linked = file.getByRole("region", { name: "Linked records" });
  await expect(share).toContainText("Demo " + model);
  await expect(linked.getByRole("link")).toHaveCount(1);
  await file.getByRole("button", { name: "Edit document details", exact: true }).click();
  const title = file.getByLabel("Title", { exact: true });
  await title.fill("Unfinished title");
  await share.getByRole("button", { name: "Review 2 matches" }).press("Enter");
  const a = share.getByRole("checkbox", { name: /Room A/ });
  const b = share.getByRole("checkbox", { name: /Room B/ });
  await expect(a).not.toBeChecked();
  await expect(b).not.toBeChecked();
  await expect(share.getByRole("button", { name: "Link manual", exact: true })).toBeDisabled();
  await share.getByRole("checkbox", { name: "Select all matches" }).press("Space");
  await b.press("Space");
  await expect(share.getByRole("button", { name: "Link manual to 1 unit", exact: true })).toBeEnabled();
  await b.press("Space");
  await expect(a).toBeChecked();
  await expect(b).toBeChecked();
  await expect(linked.getByRole("link")).toHaveCount(1);

  const requests: string[] = [];
  const filePath = new URL(page.url()).pathname;
  await page.route(url => url.pathname === filePath, async route => {
    const body = route.request().postData() ?? "";
    if (!route.request().headers()["next-action"] || !body.includes("reviewHash")) return route.continue();
    requests.push(body);
    if (requests.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    return route.abort();
  });
  await share.getByRole("button", { name: "Link manual to 2 units" }).press("Enter");
  await expect(share.getByRole("alert")).toContainText("connection was interrupted");
  await expect(a).toBeDisabled();
  const original = await page.context().cookies();
  const other = await loggedIn(browser, "marja");
  await page.context().addCookies(await other.context.cookies());
  await other.context.close();
  const retry = share.getByRole("button", { name: "Confirm manual links" });
  await retry.press("Enter");
  await expect(share.getByRole("alert")).toContainText("account that opened this manual");
  await expect(b).toBeDisabled();
  await page.context().addCookies(original);
  await retry.press("Enter");
  await expect(share.getByRole("status")).toHaveText("Manual linked to 2 units.");
  await expect(linked.getByRole("link")).toHaveCount(3);
  await expect(linked.getByRole("link", { name, exact: true })).toHaveCount(2);
  await expect(linked.getByRole("combobox", { name: "File type for " + name })).toHaveText(["Manual", "Manual"]);
  await expect(title).toHaveValue("Unfinished title");
  expect(requests).toHaveLength(3);
  expect(new Set(requests).size).toBe(1);
  const draft = page.getByRole("dialog", { name: `Schedule from ${filename} · page 2`, exact: true });
  const task = draft.getByLabel(/^What needs doing/);
  const target = draft.getByRole("combobox", { name: /^Where the work applies/ });
  const source = draft.getByRole("link", { name: `${filename} · page 2` });
  async function fromUnit(room: string) {
    const unit = linked.getByRole("listitem").filter({ hasText: room }).getByRole("link", { name, exact: true });
    const unitId = (await unit.getAttribute("href"))!.split("/").at(-1)!;
    await unit.press("Enter");
    const open = equipment.getByRole("tabpanel", { name: "Overview" }).getByRole("link", { name: filename, exact: true });
    await expect(open).toHaveAttribute("href", `${filePath}?fromEquipment=${unitId}`);
    await open.press("Enter");
    await expect(title).toHaveValue("Unfinished title");
    await expect(file.getByText(/^Page [12] \/ 2$/)).toBeVisible();
    if (await file.getByText("Page 1 / 2", { exact: true }).isVisible()) {
      await file.getByRole("button", { name: "Next", exact: true }).press("Enter");
    }
    await expect(file.getByText("Page 2 / 2", { exact: true })).toBeVisible();
    const schedule = file.getByRole("link", { name: "Schedule maintenance from this page" });
    const dest = new URLSearchParams({ filePage: `${filePath.split("/").at(-1)}:2:${unitId}` });
    await expect(schedule).toHaveAttribute("href", `/plans/new?${dest}`);
    await schedule.press("Enter");
    await expect(target).toContainText(name);
    await expect(target).toHaveAccessibleDescription(new RegExp(room));
    await expect(source).toHaveAttribute("href", new RegExp("fromEquipment=" + unitId));
  }
  await fromUnit("Room A");
  await task.fill("Clean the first filter");
  await source.press("Enter");
  await fromUnit("Room B");
  await expect(task).toBeEmpty();
  await task.fill("Inspect the second filter");
  await source.press("Enter");
  await fromUnit("Room A");
  await expect(task).toHaveValue("Clean the first filter");
});
