import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import manifest from "../fixtures/model/house-model/model.json";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("a household member can review a captured fix and attach a headset screenshot", async ({page}, info) => {
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  const base = `/api/house-model/${manifest.modelId}`;
  expect((await page.request.get(base + "/fixes")).status()).toBe(401);
  await page.addInitScript(() => {
    const xr = Object.assign(new EventTarget(), { isSessionSupported: async (mode: string) => mode === "immersive-vr" });
    Object.defineProperty(navigator, "xr", {configurable:true,value:xr});
  });
  await login(page, "marja", {next:"/house"});
  await expect(page.getByRole("button", {name:"Enter VR",exact:true})).toBeVisible();
  await expect(page.getByRole("button", {name:"Enter mixed reality",exact:true})).toHaveCount(0);
  await page.getByText("Quest controls", {exact:true}).click();
  await expect(page.getByText(/steer the landing arrow with the left stick/)).toBeVisible();
  await page.getByText("Quest controls", {exact:true}).click();
  const installed = await page.request.get(base + "/status");
  expect(installed.ok()).toBe(true);
  const {fingerprint} = await installed.json();
  const room = manifest.rooms[0]!;
  const context = { floorId: room.floorId, roomId: room.id };
  const selectedSpan = [[1.9, 1.9, 2], [2.3, 1.9, 2]];
  const duct = await page.request.put(base + "/routes", {data: {
    fingerprint, viewMode: "normal",
    route: { name: "Fixture overhead duct", system: "ventilation", medium: "supply_air",
      lifecycle: "installed", flowState: "active", certainty: "inferred",
      points: selectedSpan.map(position => ({position, ...context})) },
  }});
  expect(duct.ok(), await duct.text()).toBe(true);
  const {route} = await duct.json();
  const routeMeasurement = { routeId: route.id, ...context, selectedSpan,
    position: [2.37, 1.91, 2], method: "two_aims", registrationErrorM: 0.025 };
  const png = await sharp({create:{width:24,height:24,channels:4,background:"#559967"}}).png().toBuffer();
  const payload = {metadata: JSON.stringify({requestId:randomUUID(),fingerprint,
    viewpoint:{mode:"mr", camera:{position:[1,1.65,2],target:[1,1.65,1],projection:"perspective"},overlay:"both",
      routeMeasurement, context, view: {selection: {kind: "route", id: route.id}}}}),
    image:{name:"fixture-overlay.png",mimeType:"image/png",buffer:png}};
  const create = await page.request.post(base + "/fixes", {headers:{"x-vh-model-fix":"1"},multipart:payload});
  expect(await create.text()).not.toContain("internal_error");
  expect(create.ok()).toBe(true);
  const fix = await create.json();
  const retry = await page.request.post(base + "/fixes", {headers:{"x-vh-model-fix":"1"}, multipart:payload});
  expect(retry.ok(), await retry.text()).toBe(true);
  expect((await retry.json()).id).toBe(fix.id);
  const detail = await (await page.request.get(base + "/fixes/" + fix.id)).json();
  expect(detail.screenshots).toHaveLength(1);
  expect(detail.screenshots[0].viewpoint.routeMeasurement).toEqual(routeMeasurement);
  const {routes} = await (await page.request.get(base + "/routes")).json();
  expect(routes.find((item: {id: string}) => item.id === route.id).points).toEqual(selectedSpan);
  const name = `Fixture alignment ${info.project.name}`;
  const edited = await page.request.patch(base + "/fixes/" + fix.id, {headers:{"x-vh-model-fix":"1"},
    data:{expectedUpdatedAtMs:fix.updatedAtMs,description:name}});
  expect(edited.ok()).toBe(true);
  // The route was created after House loaded its scene. Read the updated model.
  await page.reload();
  await page.getByRole("button", {name:"View",exact:true}).click();
  await page.getByRole("button", {name:"Model fixes",exact:true}).click();
  await page.getByRole("button", {name:new RegExp(name)}).click();
  await expect(page.getByRole("textbox",{name:"Description"})).toHaveValue(name);
  await expect(page.getByText("Measured route position", {exact:true})).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect current duct" })).toBeEnabled();
  await expect(page.getByText(/Two controller aims.*2.5 cm/)).toBeVisible();
  const description = page.getByRole("textbox", { name: "Description" });
  await description.fill("Local fixture note");
  await page.getByRole("button", { name: "All fixes" }).click();
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await expect(description).toHaveValue("Local fixture note");
  const concurrent = await page.request.patch(base + "/fixes/" + fix.id, { headers: { "x-vh-model-fix": "1" },
    data: { expectedUpdatedAtMs: (await edited.json()).updatedAtMs, description: "Note from the headset" } });
  expect(concurrent.ok()).toBe(true);
  const save = page.getByRole("button", { name: "Save description" });
  const resolve = page.getByRole("button", { name: "Resolve fix" });
  const markResolved = page.getByRole("button", { name: "Mark resolved" });
  await resolve.click();
  await markResolved.click();
  const comparison = page.getByRole("region", { name: "Description saved elsewhere" });
  await expect(comparison).toContainText("Note from the headset");
  await expect(description).toHaveValue("Local fixture note");
  await expect(save).toBeDisabled();
  await expect(resolve).toBeDisabled();
  await expect(markResolved).toBeDisabled();
  const merge = comparison.getByRole("button", { name: "Keep both" });
  await description.fill("x".repeat(4_000));
  await expect(merge).toBeDisabled();
  await expect(comparison).toContainText("Shorten the combined text");
  await description.fill("Local fixture note");
  await merge.click();
  const merged = "Note from the headset\n\nLocal fixture note";
  await expect(description).toHaveValue(merged);
  await expect(comparison).toHaveCount(0);
  await page.getByRole("button", { name: "All fixes" }).click();
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await expect(description).toHaveValue(merged);
  const saved = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && response.url().endsWith(`/fixes/${fix.id}`));
  await save.click();
  const result = await saved;
  expect(result.request().headers()["x-vh-model-fix-account"]).toBeTruthy();
  const combined = await result.json();
  expect(combined).toMatchObject({ status: "pending", description: merged });
  await expect(page.getByText("Model fix saved.")).toBeVisible();
  await description.fill("Another draft");
  const remote = await page.request.patch(base + "/fixes/" + fix.id, { headers: { "x-vh-model-fix": "1" },
    data: { expectedUpdatedAtMs: combined.updatedAtMs, description: "Confirmed on Quest", status: "resolved",
      resolution: { kind: "model_revision", fingerprint } } });
  expect(remote.ok(), await remote.text()).toBe(true);
  await save.click();
  const pending = page.getByRole("button", { name: "Mark pending" });
  await expect(pending).toBeDisabled();
  await comparison.getByRole("button", { name: "Use saved description" }).click();
  await expect(description).toHaveValue("Confirmed on Quest");
  await expect(comparison).toHaveCount(0);
  await pending.click();
  await expect(resolve).toBeEnabled();
  const uploadPath = `${base}/fixes/${fix.id}/screenshots/quest`;
  const receipts: string[] = [];
  await page.route(uploadPath, async (route) => {
    const request = route.request();
    const data = await new Response(new Uint8Array(request.postDataBuffer()!), { headers: request.headers() }).formData();
    receipts.push((JSON.parse(String(data.get("metadata"))) as { requestId: string }).requestId);
    expect(request.headers()["x-vh-model-fix-account"]).toBeTruthy();
    if (receipts.length === 1) {
      expect((await route.fetch()).ok()).toBe(true);
      return route.abort(); // The server stored the image before the connection dropped.
    }
    if (receipts.length === 2) return route.abort();
    return route.continue();
  });
  const picker = page.locator('input[type="file"][accept*="image"]').last();
  await picker.setInputFiles({name:"synthetic-headset.png",mimeType:"image/png",buffer:png});
  const retryScreenshot = page.getByRole("button", { name: "Retry Quest screenshot" });
  await expect(retryScreenshot).toBeEnabled();
  await retryScreenshot.click();
  await expect(page.getByText("Quest system screenshot attached.")).toBeVisible();
  expect(receipts).toHaveLength(3);
  expect(new Set(receipts).size).toBe(1);
  await expect.poll(async () => (await (await page.request.get(base + "/fixes/" + fix.id)).json()).screenshots.length).toBe(2);
});

test("follow a saved Quest fitting by keyboard even when its recorded point moves or is replaced", async ({ page }, info) => {
  await disableServiceWorkerRegistration(page);
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await page.addInitScript(() => {
    // A previous desktop inspection left the detail panel collapsed.
    localStorage.setItem("vh.house.panels", JSON.stringify({ inspector: true }));
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      value(this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        return /webgl/i.test(type) ? null : Reflect.apply(getContext, this, [type, ...args]);
      },
    });
  });
  await login(page, "marja");
  const base = `/api/house-model/${manifest.modelId}`;
  const status = await page.request.get(`${base}/status`);
  expect(status.ok(), await status.text()).toBe(true);
  const { fingerprint } = await status.json();
  const room = manifest.rooms[0]!;
  const context = { floorId: room.floorId, roomId: room.id };
  const start = [1.9, 1.9, 2];
  const modeledPosition = [2.3, 1.9, 2];
  const updatedPosition = [2.4, 1.9, 2];
  const name = `Fixture vent ${info.project.name} ${randomUUID().slice(0, 8)}`;
  const duct = {
    name, system: "ventilation", medium: "supply_air", lifecycle: "installed", flowState: "active", certainty: "inferred",
    points: [{ position: start, ...context }, { position: modeledPosition, pointKind: "outlet", ...context }],
  };
  const created = await page.request.put(`${base}/routes`, { data: { fingerprint, viewMode: "normal", route: duct } });
  expect(created.ok(), await created.text()).toBe(true);
  const { route } = await created.json();
  const targetPointId = route.pointIds[1];
  expect(targetPointId).toBeTruthy();

  const screenshot = await sharp({ create: { width: 24, height: 24, channels: 4, background: "#559967" } }).png().toBuffer();
  const captured = await page.request.post(`${base}/fixes`, {
    headers: { "x-vh-model-fix": "1" },
    multipart: {
      metadata: JSON.stringify({ requestId: randomUUID(), fingerprint, viewpoint: {
        mode: "mr", overlay: "ducts", context,
        camera: { position: [1, 1.65, 2], target: [1, 1.65, 1], projection: "perspective" },
        view: { selection: { kind: "route", id: route.id } },
        fittingObservation: {
          routeId: route.id, targetPointId, selectedSpan: [start, modeledPosition], ...context,
          position: [2.42, 1.9, 2], modeledPosition, method: "two_aims", wallInward: [-1, 0, 0],
        },
      } }),
      image: { name: "synthetic-quest-overlay.png", mimeType: "image/png", buffer: screenshot },
    },
  });
  expect(captured.ok(), await captured.text()).toBe(true);

  const edited = await page.request.put(`${base}/routes`, { data: { fingerprint, viewMode: "normal", route: {
    ...duct, id: route.id, points: [
      { ...duct.points[0], id: route.pointIds[0] },
      { ...duct.points[1], id: targetPointId, position: updatedPosition },
    ],
  } } });
  expect(edited.ok(), await edited.text()).toBe(true);
  const { route: updated } = await edited.json();
  expect(updated.pointIds).toEqual(route.pointIds);
  expect(updated.points[1]).toEqual(updatedPosition);

  const fix = page.getByRole("dialog", { name: "Model fix", exact: true });
  const inspector = info.project.name.startsWith("phone")
    ? page.getByRole("dialog", { name: "Selected item" })
    : page.getByRole("region", { name: "Selected item details" });
  const details = page.getByRole("region", { name: "Selected item details" });
  const reviewFromView = async () => {
    await page.getByRole("button", { name: "View", exact: true }).click();
    await page.getByRole("button", { name: "Model fixes", exact: true }).click();
    const list = page.getByRole("dialog", { name: "Model fixes", exact: true });
    await expect(fix.or(list)).toBeVisible();
    if (await list.isVisible()) await list.getByRole("button", { name: new RegExp(name) }).click();
  };
  const openFix = async () => {
    await page.goto("/house");
    await expect(page.getByText("The 3D view could not start.", { exact: true })).toBeVisible();
    await reviewFromView();
  };
  const followDuct = async () => {
    const inspect = fix.getByRole("button", { name: "Inspect current duct" });
    await inspect.focus();
    await inspect.press("Enter");
    await expect(fix).toBeHidden();
    await expect(page.getByRole("dialog", { name: "View settings" })).toBeHidden();
    await expect(inspector.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(details).toBeFocused();
  };

  await openFix();
  await expect(fix.getByText("Original offset · 12.0 cm")).toBeVisible();
  await expect(fix.getByText("Current modeled point · 2.0 cm from the measured centre")).toBeVisible();
  await expect(fix.getByRole("button", { name: "Open saved view" })).toBeDisabled();
  await followDuct();

  await inspector.getByRole("button", { name: "Edit path", exact: true }).click();
  await expect(inspector.getByRole("heading", { name: `Route path — ${name}` })).toBeVisible();
  if (info.project.name.startsWith("phone")) await inspector.getByRole("button", { name: "Close", exact: true }).click();
  await reviewFromView();
  const description = fix.getByRole("textbox", { name: "Description", exact: true });
  await description.fill("Keep these unsaved review notes");
  const inspectAction = fix.getByRole("button", { name: "Inspect current duct" });
  const switchPrompt = page.getByRole("dialog", { name: "Save your current edit?" });
  const requestFollow = async () => {
    await inspectAction.focus();
    await inspectAction.press("Enter");
    await expect(switchPrompt).toBeVisible();
  };
  await requestFollow();
  await switchPrompt.getByRole("button", { name: "Keep editing", exact: true }).press("Enter");
  await expect(fix).toBeVisible();
  await expect(description).toHaveValue("Keep these unsaved review notes");
  await expect(inspectAction).toBeFocused();

  let failedSave = false;
  await page.route(`**${base}/routes`, async (request) => {
    if (request.request().method() !== "PUT") { await request.continue(); return; }
    failedSave = true;
    await request.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
  });
  await requestFollow();
  await switchPrompt.getByRole("button", { name: "Save and continue", exact: true }).press("Enter");
  await expect(fix.getByText("The view stayed here.", { exact: false })).toBeVisible();
  await expect(inspectAction).toBeFocused();
  expect(failedSave).toBe(true);
  await page.unroute(`**${base}/routes`);

  await requestFollow();
  await switchPrompt.getByRole("button", { name: "Discard", exact: true }).press("Enter");
  await expect(fix).toBeHidden();
  await expect(inspector.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(details).toBeFocused();

  const upperRoom = manifest.rooms.find((entry) => entry.floorId !== room.floorId)!;
  const reassignedPoint = { ...duct.points[1], position: [2.4, 4.7, 2], floorId: upperRoom.floorId, roomId: upperRoom.id };
  const editOutlet = async (id?: string) => {
    const response = await page.request.put(`${base}/routes`, { data: { fingerprint, viewMode: "normal", route: {
      ...duct, id: route.id, points: [
        { ...duct.points[0], id: route.pointIds[0] },
        { ...reassignedPoint, id },
      ],
    } } });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).route;
  };
  expect((await editOutlet(targetPointId)).pointIds[1]).toBe(targetPointId);
  await openFix();
  await expect(fix.getByText("The recorded point is now assigned to", { exact: false })).toContainText(upperRoom.name);
  await expect(fix.getByText("Recorded point’s current position · 280.0 cm from the measured centre")).toBeVisible();
  await expect(fix.getByText("Current modeled point", { exact: false })).toHaveCount(0);

  expect((await editOutlet()).pointIds[1]).not.toBe(targetPointId);
  await openFix();
  await expect(fix.getByText("Current fitting identity needs verification.", { exact: true })).toBeVisible();
  await expect(fix.getByText("from the measured centre", { exact: false })).toHaveCount(0);
  await followDuct();
});
