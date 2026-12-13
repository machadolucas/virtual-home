import { expect, test } from "@playwright/test";
import type { SurfaceFinish } from "@/house/model/surfaceFinish";
import { openHouse, vh, waitForHook, waitForStableFrames } from "./helpers/house";

test("the surface picker changes the visible finish without changing colour or the camera", async ({ page }, info) => {
  const id = "s-r-l-a-floor";
  const tint = "#d4c7a8";
  const errors: string[] = [];
  page.on("console", message => {
    if (message.type() === "error" && /shader|webgl|three\./i.test(message.text())) errors.push(message.text());
  });
  const finishes: Record<string, SurfaceFinish> = {};
  await page.route("**/api/house-model/fixture-house/colors*", route => {
    if (route.request().method() === "PATCH") {
      const { writes } = route.request().postDataJSON();
      for (const w of writes) {
        expect(w.surfaceId).toBe(id);
        expect(w.colorHex).toBeUndefined();
        if (w.finish === null) delete finishes[id];
        else finishes[id] = w.finish;
      }
    }
    return route.fulfill({ json: { overrides: { [id]: tint }, finishes, stale: [] } });
  });

  await openHouse(page, { sel: "room:r-l-a" });
  await expect.poll(() => vh(page).materialHex(id)).toBe(tint);
  await page.getByText("Edit surface finishes", { exact: true }).click();
  await page.getByRole("button", { name: /Edit finish for Floor .*s-r-l-a-floor/ }).click();
  const picker = page.getByRole("combobox", { name: "Finish", exact: true });
  await expect(picker.locator("option:checked")).toContainText("Pine boards");
  await waitForStableFrames(page, 600);
  const canvas = page.locator("canvas").first();
  const pine = await canvas.screenshot();
  await picker.selectOption("tile");
  for (const [label, value] of [["Width (m)", "0.45"], ["Height (m)", "0.25"], ["Rotation (°)", "30"]] as const) {
    const input = page.getByLabel(label, { exact: true });
    await input.fill(value);
    await input.press("Enter");
  }
  await expect.poll(() => finishes[id]).toEqual({ kind: "tile", widthM: 0.45, heightM: 0.25, rotationDeg: 30 });
  await waitForStableFrames(page, 600);
  const tile = await canvas.screenshot();
  if (!info.project.name.includes("phone")) expect(tile.equals(pine)).toBe(false);
  await info.attach("tile.png", { body: tile, contentType: "image/png" });
  await expect.poll(() => vh(page).materialHex(id)).toBe(tint);
  await page.reload();
  await waitForHook(page);
  await vh(page).settled();
  await vh(page).select({ kind: "surface", id });
  await expect(picker).toHaveValue("tile");
  await expect(page.getByLabel("Rotation (°)", { exact: true })).toHaveValue("30");
  await picker.selectOption("");
  await expect.poll(() => finishes[id]).toBeUndefined();
  expect(await vh(page).materialHex(id)).toBe(tint);
  expect(errors).toEqual([]);
});
