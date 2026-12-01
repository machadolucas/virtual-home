import { expect, test, type Locator } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { emitHaBatch, installSyntheticHa, openSyntheticHa, type SyntheticHaItem } from "./helpers/liveHa";
import type { Placement } from "@/house/model/types";

test.use({
  serviceWorkers: "block",
  launchOptions: { args: ["--disable-gpu", "--disable-webgl", "--disable-webgl2"] },
});
test.skip(({ browserName }) => browserName !== "chromium", "Synthetic Chromium sensor stream");

const door = {
  id: "fixture-inspector-door", modelId: "fixture-house", equipmentId: "asset-inspector-door",
  name: "Fixture door contact", category: "sensor", symbol: "lamp_post",
  position: [1.5, 0.4, 1.5], rotationYDeg: 0, mount: { kind: "floor", height: 0.4 },
  floorId: "f-lower", roomId: "r-l-a", surfaceId: null, locationNote: "", photoId: null,
  entityId: "binary_sensor.inspector_contact",
  linkedEntities: [
    { entityId: "binary_sensor.inspector_contact", registryId: "fixture-contact", role: "primary", source: "entity", name: "Door contact", deviceClass: "door", unit: null },
    { entityId: "binary_sensor.inspector_occupancy", role: "status", source: "entity", name: "Occupancy", deviceClass: "occupancy", unit: null },
    { entityId: "sensor.inspector_temperature", role: "status", source: "entity", name: "Temperature", deviceClass: "temperature", unit: "°C" },
    { entityId: "sensor.inspector_battery", role: "battery_level", source: "entity", name: "Battery", deviceClass: "battery", unit: "%" },
  ],
} satisfies Placement;

function valueOf(region: Locator, label: string) {
  return region.getByText(label, { exact: true }).locator("+ dd");
}

test("inspect linked equipment without WebGL as readings change or go offline", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await installSyntheticHa(page);
  await page.route("**/api/house-model/fixture-house/placements*", async route => {
    const placeable = new URL(route.request().url()).searchParams.get("options") === "placeable";
    await route.fulfill({ json: placeable ? { placeable: [] } : { placements: [door], stale: [], partialFields: [] } });
  });
  await page.route("**/api/equipment/asset-inspector-door/controls", route =>
    route.fulfill({ json: { connected: true, entities: [] } }));
  await login(page, "marja", { next: "/house" });
  if (isMobile) await page.getByRole("button", { name: "Browse / Add", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search the property" }).fill(door.name);
  await page.getByRole("list", { name: "House items" })
    .getByRole("button", { name: /^Fixture door contact / }).press("Enter");
  const inspector = page.getByRole("region", { name: "Selected item details", exact: true });
  const primary = inspector.getByRole("region", { name: "Home Assistant state" });
  const readings = inspector.getByRole("region", { name: "Sensor readings" });
  await expect(inspector.getByRole("heading", { name: door.name })).toBeVisible();
  await expect(inspector).not.toContainText(/camera streams/i);

  await expect(inspector.getByText("Height above floor", { exact: true })).toBeHidden();
  await inspector.getByText("Placement measurements", { exact: true }).press("Enter");
  await expect(valueOf(inspector, "Height above floor")).toHaveText("0.400 m");
  await expect(readings.getByText("Door contact", { exact: true })).toHaveCount(0);

  await openSyntheticHa(page);
  await expect(valueOf(primary, "Door contact")).toHaveText("No reading yet");
  await expect(valueOf(readings, "Occupancy")).toHaveText("No reading yet");
  await expect(inspector).not.toContainText("No Home Assistant link");

  const now = Date.now();
  const items: SyntheticHaItem[] = [
    { topic: "ha.state", key: "binary_sensor.renamed_contact", payload: { registryId: "fixture-contact", state: "off", lastUpdated: now } },
    { topic: "ha.state", key: door.entityId, payload: { registryId: "fixture-other-contact", state: "on", lastUpdated: now } },
    { topic: "ha.state", key: "binary_sensor.inspector_occupancy", payload: { state: "off", lastUpdated: now } },
    { topic: "ha.state", key: "sensor.inspector_temperature", payload: { state: "0", lastUpdated: now - 3 * 3_600_000 } },
    { topic: "ha.state", key: "sensor.inspector_battery", payload: { state: "unknown", lastUpdated: now } },
  ];
  await emitHaBatch(page, items);
  await expect(valueOf(primary, "Door contact")).toHaveText("Closed");
  await expect(valueOf(readings, "Occupancy")).toHaveText("Unoccupied");
  await expect(valueOf(readings, "Temperature")).toHaveText("0 °C (stale)");
  await expect(valueOf(readings, "Battery")).toHaveText("Unknown");
  await emitHaBatch(page, [
    { topic: "ha.state", key: "binary_sensor.renamed_contact", payload: { registryId: "fixture-contact", state: "on", lastUpdated: now + 1 } },
    { topic: "ha.state", key: "binary_sensor.inspector_occupancy", payload: { state: "unavailable", lastUpdated: now + 1 } },
  ], 2);
  await expect(valueOf(primary, "Door contact")).toHaveText("Open");
  await expect(valueOf(readings, "Occupancy")).toHaveText("Unavailable");

  await openSyntheticHa(page, { status: "disconnected", items });
  await expect(valueOf(primary, "Door contact")).toHaveText("Home Assistant disconnected");
  await expect(valueOf(readings, "Temperature")).toHaveText("Home Assistant disconnected");
  await expect(inspector).not.toContainText("0 °C");
});
