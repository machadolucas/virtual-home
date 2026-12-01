import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import manifest from "../fixtures/model/house-model/model.json";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";
import type { RoomSurveyCapture } from "@/house/roomSurveyTypes";

test("survey entry follows AR capability and saved room evidence opens on desktop and phone", async ({
  page,
}, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const base = `/api/house-model/${manifest.modelId}`;
  expect((await page.request.get(base + "/surveys")).status()).toBe(401);
  await page.addInitScript(() => {
    const xr = Object.assign(new EventTarget(), {
      isSessionSupported: async (mode: string) => mode === "immersive-ar",
    });
    Object.defineProperty(navigator, "xr", { configurable: true, value: xr });
  });
  await login(page, "marja", { next: "/house" });
  await expect(page.getByRole("button", { name: "Survey room", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enter VR", exact: true })).toHaveCount(0);
  await page.getByText("Quest controls", { exact: true }).click();
  await expect(page.getByText(/Quest controls the play boundary/)).toBeVisible();
  await page.getByText("Quest controls", { exact: true }).click();
  const { fingerprint } = await (await page.request.get(base + "/status")).json();
  const room = manifest.rooms.find((r) => r.id === "r-l-a")!;
  const headers = { "x-vh-room-survey": "1" };
  const geometry = {
    scope: "full",
    surfaces: [
      {
        source: "mesh",
        label: "table",
        points: [
          [1, 0.8, 1],
          [1.6, 0.8, 1],
          [1, 0.8, 1.6],
        ],
        indices: [0, 1, 2],
      },
    ],
    measurements: [{ kind: "distance", a: [1, 0.8, 1], b: [1.6, 0.8, 1] }],
  };
  const payload = {
    requestId: randomUUID(),
    fingerprint,
    floorId: room.floorId,
    roomId: room.id,
    registrationErrorM: 0.021,
    geometry,
  };
  const saved = await page.request.post(base + "/surveys", { data: payload, headers });
  expect(saved.ok(), await saved.text()).toBe(true);
  const { id } = await saved.json();
  const record = `${base}/surveys/${id}`;
  expect((await (await page.request.get(record + "/geometry")).json()).surfaces).toEqual(geometry.surfaces);
  const note = `Measured fixture ${info.project.name} ${randomUUID().slice(0, 8)}`;
  const observation = await page.request.post(record + "/observations", {
    headers,
    data: { kind: "new_object", requestId: randomUUID(), position: [1, 0.8, 1], description: note },
  });
  expect(observation.ok(), await observation.text()).toBe(true);
  if (info.project.name === "phone") await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("button", { name: "Room surveys", exact: true }).click();
  await page
    .getByRole("button", { name: /Room A.*alignment residual/ })
    .first()
    .click();
  await expect(page.getByText("2.1 cm", { exact: true })).toBeVisible();
  await expect(page.getByText(/Distance · 60.0 cm/)).toBeVisible();
  await page.getByRole("button", { name: "New object observation", exact: true }).click();
  await expect(page.getByText(note, { exact: false }).first()).toBeVisible();
});

test("the House toolbar retries the exact survey request after its response is lost", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "marja", { next: "/house" });
  await page.waitForFunction(() => window.__vhSurveyFixture?.ready());
  const base = `/api/house-model/${manifest.modelId}`;
  const { fingerprint } = await (await page.request.get(`${base}/status`)).json();
  const room = manifest.rooms.find((entry) => entry.id === "r-l-a")!;
  const capture: RoomSurveyCapture = {
    requestId: randomUUID(), fingerprint, floorId: room.floorId, roomId: room.id, registrationErrorM: 0.023,
    geometry: { surfaces: [{ source: "manual", points: [[1, 0.8, 1]] }], measurements: [] },
  };
  const requests: { body: string | null; account: string | undefined }[] = [];
  let savedId: string | undefined;
  await page.route((url) => url.pathname === `${base}/surveys`, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    requests.push({ body: request.postData(), account: request.headers()["x-vh-room-survey-account"] });
    if (requests.length > 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    savedId = (await response.json()).id;
    await route.abort();
  });
  // Use the fixture hook for the sampled geometry; the survey pilot's disposal is covered in its unit fixture.
  const staged = await page.evaluate(async (input) => {
    try { await window.__vhSurveyFixture!.submit(input); return true; }
    catch { return false; }
  }, capture);
  expect(staged).toBe(false);
  expect(savedId).toBeTruthy();
  const retry = page.getByRole("button", { name: "Retry room reference", exact: true });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(page.getByText("Room reference saved to Room surveys.", { exact: true })).toBeVisible();
  await expect(retry).toBeHidden();
  expect(requests).toHaveLength(2);
  expect(requests[0]?.account).toBeTruthy();
  expect(requests[1]).toEqual(requests[0]);
  expect(await (await page.request.get(`${base}/surveys/${savedId}/geometry`)).json()).toEqual(capture.geometry);
});

test("a failed survey cross-link offers retry without showing the previous survey", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "marja", { next: "/house" });
  const base = `/api/house-model/${manifest.modelId}`;
  const status = await page.request.get(`${base}/status`);
  expect(status.ok(), await status.text()).toBe(true);
  const { fingerprint } = await status.json();
  const headers = { "x-vh-room-survey": "1" };
  const roomA = manifest.rooms.find(room => room.id === "r-l-a")!;
  const roomB = manifest.rooms.find(room => room.id === "r-l-b")!;
  const residualA = isMobile ? 0.045 : 0.047;
  const saveSurvey = async (room: typeof roomA, x: number, registrationErrorM: number) => {
    const saved = await page.request.post(`${base}/surveys`, { headers, data: {
      requestId: randomUUID(), fingerprint, floorId: room.floorId, roomId: room.id, registrationErrorM,
      geometry: { surfaces: [{ source: "manual", points: [[x, 0.8, 1]] }], measurements: [] },
    } satisfies RoomSurveyCapture });
    expect(saved.ok(), await saved.text()).toBe(true);
    return (await saved.json()).id as string;
  };
  await saveSurvey(roomA, 1, residualA);
  const id = await saveSurvey(roomB, 3.5, 0.046);
  const record = `${base}/surveys/${id}`;
  const note = `Fixture linked observation ${randomUUID()}`;
  const observation = await page.request.post(`${record}/observations`, {
    headers,
    data: { kind: "new_object", requestId: randomUUID(), position: [3.5, 0.8, 1], description: note },
  });
  expect(observation.ok(), await observation.text()).toBe(true);

  const view = page.getByRole("button", { name: "View", exact: true });
  if (isMobile) await view.click();
  await page.getByRole("button", { name: "Room surveys", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`Room A.*${(residualA * 100).toFixed(1)} cm alignment residual`) }).first().click();
  const previous = page.getByRole("dialog", { name: "Room A", exact: true });
  await expect(previous.getByRole("button", { name: "Preview in house" })).toBeVisible();
  await previous.getByRole("button", { name: "Close", exact: true }).click();
  await expect(previous).toBeHidden();

  if (!isMobile) await view.click();
  await page.getByRole("button", { name: "Model fixes", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(note) }).click();
  const fix = page.getByRole("dialog", { name: "Model fix", exact: true });
  const finish = Promise.withResolvers<void>();
  await page.route(url => url.pathname === record, async route => {
    await finish.promise;
    await route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
  }, { times: 1 });
  const pending = page.getByRole("dialog", { name: "Room survey", exact: true });
  try {
    await fix.getByRole("button", { name: "Open room survey", exact: true }).press("Enter");
    await expect(pending.getByText("Loading room survey…", { exact: true })).toBeVisible();
    await expect(previous).toBeHidden();
  } finally { finish.resolve(); }
  await expect(pending.getByRole("alert")).toBeVisible();
  await expect(previous).toBeHidden();
  await expect(pending.getByRole("button", { name: "Preview in house" })).toHaveCount(0);
  await pending.getByRole("button", { name: "Retry survey", exact: true }).press("Enter");
  const linked = page.getByRole("dialog", { name: "Room B", exact: true });
  await expect(linked.getByRole("button", { name: "New object observation", exact: true })).toBeVisible();
  await expect(previous).toBeHidden();
});
