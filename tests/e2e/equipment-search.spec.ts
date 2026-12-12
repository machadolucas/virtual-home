import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("a room placement leads from directory search to the exact marker without assigning the inventory record", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const name = `Fixture hygrometer ${Date.now()}`;
  const form = page.getByRole("dialog", { name: "New equipment", exact: true });
  await form.getByRole("textbox", { name: /^Name/ }).fill(name);
  await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
  const equipmentId = new URL(page.url()).pathname.split("/").at(-1)!;
  const base = "/api/house-model/fixture-house";
  const { fingerprint } = await (await page.request.get(`${base}/status`)).json() as { fingerprint: string };
  const marker = randomUUID();
  const saved = await page.request.put(`${base}/placements`, { data: {
    fingerprint, viewMode: "normal", placement: { id: marker, equipmentId, placementKind: "body",
      floorId: "f-lower", roomId: "r-l-a", position: [1, 0.8, 1] },
  } });
  expect(saved.ok()).toBe(true);

  await page.goto("/tasks/new");
  const work = page.getByRole("dialog", { name: "Add work", exact: true });
  await work.getByLabel(/^What needs doing/).fill("Check the reading");
  await work.getByRole("combobox", { name: /^What it is attached to/ }).press("Enter");
  const search = page.getByRole("searchbox", { name: "Search options", exact: true });
  await search.fill(`Room A ${name}`);
  const mapped = page.getByRole("option", { name: new RegExp(name) });
  await expect(mapped).toContainText("Room from House · Room A");
  await search.press("Enter");
  await work.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(task.getByText(/^Room from House · Room A/)).toBeVisible();
  await expect(task.getByRole("link", { name: /Locate.*[Hh]ouse/ })).toHaveAttribute("href", `/house?sel=equipment:${marker}`);

  await page.goto("/equipment");
  await page.getByRole("searchbox", { name: "Filter equipment", exact: true }).fill(`Room A ${name}`);
  const item = page.getByRole("link", { name: new RegExp(name) });
  await expect(item).toContainText("Room from House");
  await item.click();
  await expect(record.getByRole("link", { name: /Locate equipment in House.*Room A/ }))
    .toHaveAttribute("href", `/house?sel=equipment:${marker}`);
  await record.getByRole("button", { name: "Edit details", exact: true }).click();
  const location = record.getByRole("combobox", { name: "Location", exact: true });
  await expect(location).toHaveText("Use room from House · Room A");
  await location.click();
  await page.getByRole("option", { name: /^Room B(?:\s|$)/ }).click();
  await record.getByRole("group", { name: "Equipment form actions" }).getByRole("button", { name: "Save changes" }).click();
  await expect(record.getByRole("button", { name: "Edit details", exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Edit details", exact: true }).click();
  await expect(location).toHaveText("Room B");
  await location.click();
  await page.getByRole("option", { name: "Use room from House · Room A" }).click();
  await record.getByRole("group", { name: "Equipment form actions" }).getByRole("button", { name: "Save changes" }).click();
  await expect(record.getByRole("link", { name: /Locate equipment in House.*Room A/ }))
    .toHaveAttribute("href", `/house?sel=equipment:${marker}`);

  const outside = await page.request.put(`${base}/placements`, { data: {
    fingerprint, viewMode: "normal", placement: { id: marker, equipmentId, placementKind: "body",
      floorId: "f-lower", position: [-2, 0.8, -2] },
  } });
  expect(outside.ok()).toBe(true);
  await page.goto("/equipment");
  const filter = page.getByRole("searchbox", { name: "Filter equipment", exact: true });
  await filter.fill(`Room A ${name}`);
  await expect(item).toHaveCount(0);
  await filter.fill(`Lower floor ${name}`);
  await expect(item).toContainText("Map level only");
  await item.press("Enter");
  await expect(record.getByRole("link", { name: /Locate equipment in House.*Map level.*Lower floor/ }))
    .toHaveAttribute("href", `/house?sel=equipment:${marker}`);
  await record.getByRole("button", { name: "Edit details", exact: true }).click();
  await expect(location).toHaveText("Use map level · Lower floor");

  await page.goto("/tasks/new");
  await work.getByRole("combobox", { name: /^What it is attached to/ }).press("Enter");
  await search.fill(`Room A ${name}`);
  await expect(mapped).toHaveCount(0);
  await search.fill(`Lower floor ${name}`);
  await expect(mapped).toContainText("Map level only · Lower floor");
});

test("equipment combines search clues and selects only the filtered rows", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "lucas", { next: "/equipment" });
  const filter = page.getByRole("searchbox", { name: "Filter equipment", exact: true });
  const eave = page.getByRole("link", { name: /^Eave spot\b/ });
  const yard = page.getByRole("link", { name: /^Yard lamp\b/ });
  const select = page.getByRole("button", { name: "Select equipment", exact: true });
  const done = page.getByRole("button", { name: "Done selecting", exact: true });
  const remove = page.getByRole("button", { name: "Remove selected", exact: true });

  for (const name of ["Add equipment", "Systems", "Trash", "Import from Home Assistant"]) {
    await expect(page.getByRole("link", { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(select).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("checkbox", { name: "Select Eave spot", exact: true })).toHaveCount(0);
  await expect(remove).toHaveCount(0);

  // Seeded equipment has Outdoor as its category, outside its name or model fields.
  await filter.fill("outdoor");
  await expect(eave).toBeVisible();
  await expect(yard).toBeVisible();
  await filter.fill("outdoor eave");
  await expect(eave).toBeVisible();
  await expect(yard).toHaveCount(0);
  await filter.fill("  Éave   OUTDOOR  ");
  await expect(eave).toBeVisible();
  await expect(yard).toHaveCount(0);

  await select.press("Enter");
  await expect(done).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("checkbox", { name: "Select all filtered", exact: true }).check();
  await expect(page.getByText("1 shown · 1 selected", { exact: true })).toBeVisible();

  await filter.fill("outdoor yard");
  await expect(page.getByText("1 shown · 1 selected · 1 hidden by the filter", { exact: true })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Select Yard lamp", exact: true })).not.toBeChecked();
  await remove.click();
  const confirm = page.getByRole("dialog", { name: "Remove 1 equipment unit?", exact: true });
  await expect(confirm.getByText("Eave spot · Hidden by the filter", { exact: true })).toBeVisible();
  await expect(confirm.getByText("Yard lamp", { exact: true })).toHaveCount(0);
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(remove).toBeFocused();

  await filter.fill("  Éave   OUTDOOR  ");
  await eave.click();
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(record.getByRole("heading", { name: "Eave spot", exact: true })).toBeVisible();
  await record.getByRole("button", { name: "Close", exact: true }).click();
  await expect(filter).toHaveValue("  Éave   OUTDOOR  ");
  await expect(eave).toBeVisible();
  await expect(yard).toHaveCount(0);

  await filter.fill("no equipment with this combination");
  await expect(page.getByRole("status").filter({ hasText: "No equipment matches" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filter", exact: true }).press("Enter");
  await expect(filter).toBeFocused();
  await expect(filter).toHaveValue("");
  await expect(page.getByRole("checkbox", { name: "Select Eave spot", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Select Yard lamp", exact: true })).not.toBeChecked();
  await done.press("Enter");
  await expect(page.getByRole("checkbox", { name: "Select Eave spot", exact: true })).toHaveCount(0);
  await expect(remove).toHaveCount(0);
  await select.click();
  await expect(page.getByRole("checkbox", { name: "Select Eave spot", exact: true })).not.toBeChecked();
  await expect(remove).toBeDisabled();
});

test("an earlier equipment name still opens the right unit from the directory and global search", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/equipment/new" });
  const old = `Fán label ${Date.now()}`;
  const name = `New unit ${Date.now()}`;
  const form = page.getByRole("dialog", { name: "New equipment", exact: true });
  await form.getByRole("textbox", { name: /^Name/ }).fill(old);
  await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
  const record = page.getByRole("dialog", { name: "Equipment", exact: true });
  await expect(record.getByRole("heading", { name: old, exact: true })).toBeVisible();
  const path = new URL(page.url()).pathname;
  await record.getByRole("button", { name: "Edit details", exact: true }).click();
  await record.getByRole("textbox", { name: /^Name/ }).fill(name);
  await record.getByRole("group", { name: "Equipment form actions" }).getByRole("button", { name: "Save changes" }).click();
  await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
  const query = old.replace("Fán", "FAN");
  await page.goto("/equipment");
  await page.getByRole("searchbox", { name: "Filter equipment", exact: true }).fill(query);
  const match = page.getByRole("main").getByRole("link", { name: new RegExp(name) });
  await expect(match).toContainText(`Previously “${old}”`);
  await expect(match).toHaveAttribute("href", path);
  await page.goto(`/search?q=${encodeURIComponent(query)}`);
  await expect(match).toContainText(`Previously “${old}”`);
  await match.click();
  await expect(record.getByRole("heading", { name, exact: true })).toBeVisible();
});
