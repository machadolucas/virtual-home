import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import type { Placement } from "@/house/model/types";
import type { EquipmentPlacementOptions } from "@/house/store/dataApi";

test.use({ serviceWorkers: "block" });

test("open placed and unplaced equipment from a room, with the room still selected on return", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/equipment/new" });
  const stamp = Date.now();
  const placedName = `Room overview fixture sensor ${stamp}`;
  const assignedName = `Room overview spare sensor ${stamp}`;
  const secondaryName = `Room overview access-only unit ${stamp}`;
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });

  async function create(name: string, locationName: string) {
    const form = page.getByRole("dialog", { name: "New equipment", exact: true });
    await form.getByRole("textbox", { name: /^Name/ }).fill(name);
    await form.getByRole("combobox", { name: "Location", exact: true }).click();
    await page.getByRole("option", { name: new RegExp(`^${locationName}(?:\\s|$)`) }).click();
    await form.getByRole("button", { name: "Add the equipment", exact: true }).click();
    await expect(equipment.getByRole("heading", { name, exact: true })).toBeVisible();
    return new URL(page.url()).pathname.split("/").at(-1)!;
  }

  const placedId = await create(placedName, "Room B");
  await page.goto("/equipment/new");
  const assignedId = await create(assignedName, "Room A");
  await page.goto("/equipment/new");
  const secondaryId = await create(secondaryName, "Room A");
  const modelBase = "/api/house-model/fixture-house";
  const status = await page.request.get(`${modelBase}/status`);
  expect(status.ok()).toBe(true);
  const { fingerprint } = await status.json() as { fingerprint: string };
  const placementId = randomUUID();
  for (const [id, kind, equipmentId, roomId, position] of [
    [placementId, "body", placedId, "r-l-a", [1, 0.8, 1]],
    [randomUUID(), "access_panel", placedId, "r-l-a", [1.5, 0.8, 1]],
    [randomUUID(), "access_panel", secondaryId, "r-l-b", [3, 0.8, 3]],
  ] as const) {
    const saved = await page.request.put(`${modelBase}/placements`, {
      data: { fingerprint, viewMode: "normal", placement: {
        id, equipmentId, placementKind: kind, floorId: "f-lower", roomId, position,
      } },
    });
    expect(saved.ok()).toBe(true);
  }

  // The requests still go through the real handlers. Isolate these two assets from
  // other tests sharing the synthetic model and database.
  const allowedAssets = new Set([placedId, assignedId, secondaryId]);
  let placementsLoads = 0;
  let placeableLoads = 0;
  await page.route(`**${modelBase}/placements*`, async route => {
    const response = await route.fetch();
    const json = await response.json() as Partial<EquipmentPlacementOptions> & { placements?: Placement[] };
    if (json.placeable) {
      placeableLoads += 1;
      json.placeable = json.placeable.filter(item => allowedAssets.has(item.assetId));
    }
    if (json.roomAssignments) json.roomAssignments = json.roomAssignments.filter(item => allowedAssets.has(item.assetId));
    if (json.placements) {
      placementsLoads += 1;
      json.placements = json.placements.filter(item => allowedAssets.has(item.equipmentId));
    }
    await route.fulfill({ response, json });
  });

  await page.goto("/house");
  const roomEquipment = page.getByRole("region", { name: "Equipment in this room", exact: true });
  const items = page.getByRole("list", { name: "House items", exact: true });
  const propertySearch = page.getByRole("searchbox", { name: "Search the property", exact: true });
  async function inspectRoom(name: string) {
    if (isMobile) await page.getByRole("button", { name: "Browse / Add", exact: true }).click();
    await propertySearch.fill(name);
    await items.getByRole("button", { name: new RegExp(`^${name} `) }).press("Enter");
    await expect(roomEquipment).toBeVisible();
  }
  await inspectRoom("Room A");
  const placed = roomEquipment.getByRole("link", { name: placedName, exact: true });
  const assigned = roomEquipment.getByRole("link", { name: assignedName, exact: true });
  await expect(roomEquipment.getByRole("listitem")).toHaveCount(3);
  await expect(placed).toHaveAttribute("href", `/equipment/${placedId}`);
  await expect(assigned).toHaveAttribute("href", `/equipment/${assignedId}`);
  await expect(assigned).toHaveAccessibleDescription("No current model position");
  const secondary = roomEquipment.getByRole("link", { name: secondaryName, exact: true });
  await expect(secondary).toHaveAttribute("href", `/equipment/${secondaryId}`);
  await expect(secondary).toHaveAccessibleDescription("No current model position");
  await expect(roomEquipment.getByRole("button")).toHaveCount(2);
  await expect(roomEquipment.getByRole("button", { name: `Place ${assignedName} in this room` })).toBeVisible();
  await expect(roomEquipment.getByRole("button", { name: `Place ${secondaryName} in this room` })).toHaveCount(0);

  const origin = page.url();
  await assigned.press("Enter");
  await expect(equipment.getByRole("heading", { name: assignedName, exact: true })).toBeVisible();
  await equipment.getByRole("button", { name: "Close", exact: true }).press("Enter");
  await expect(page).toHaveURL(origin);
  await expect(assigned).toBeFocused();
  await placed.press("Enter");
  await expect(equipment.getByRole("heading", { name: placedName, exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(origin);
  await expect(roomEquipment).toBeVisible();

  await roomEquipment.getByRole("button", { name: `Select in model: ${placedName}` }).press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("sel") === `equipment:${placementId}`);
  await expect(page.getByRole("region", { name: "Selected item details", exact: true }).getByRole("heading", { name: placedName, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save placement", exact: true })).toHaveCount(0);

  if (isMobile) {
    await page.getByRole("dialog", { name: "Selected item", exact: true }).getByRole("button", { name: "Close", exact: true }).press("Enter");
  }
  await inspectRoom("Room B");
  await expect(roomEquipment.getByText("No current equipment linked to this room.", { exact: true })).toBeVisible();
  expect(placementsLoads).toBe(1);
  expect(placeableLoads).toBe(1);
});
