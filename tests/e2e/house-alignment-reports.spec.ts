import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import manifest from "../fixtures/model/house-model/model.json";
import { login, nextClientIp } from "./fixtures";
import { disableServiceWorkerRegistration } from "./helpers/house";

test("returning to House on the same connection syncs the queued headset report once", async ({ page }) => {
  const base = "/api/house-model/" + manifest.modelId;
  const id = randomUUID();
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await login(page, "marja", { next: "/house" });
  await page.waitForFunction(() => window.__vhSurveyFixture?.ready());
  const key = await page.evaluate(async ({ base, id }) => {
    const { user } = await (await fetch("/api/auth/get-session")).json();
    const { fingerprint } = await (await fetch(base + "/status")).json();
    const key = `vh:alignment:${encodeURIComponent(user.id)}:${encodeURIComponent(base)}:${id}`;
    localStorage.setItem(key, JSON.stringify({
      id, userId: user.id, fingerprint, startedAtMs: Date.now() - 1500, elapsedMs: 1500,
      revision: 3, mode: "mr", status: "ended", roomId: null, features: [], snapshots: [], events: [],
    }));
    return key;
  }, { base, id });
  let posts = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === base + "/alignment-attempts" && request.method() === "POST") posts++;
  });
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), key)).toBeNull();
  expect(posts).toBe(1);
  const record = await page.request.get(base + "/alignment-attempts/" + id);
  expect(record.ok()).toBe(true);
  expect(await record.json()).toMatchObject({ id, revision: 3, status: "ended" });
});

test("a native Quest checkpoint is readable in the signed-in House timeline", async ({ page }) => {
  const base = "/api/house-model/" + manifest.modelId;
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "marja", { next: "/house" });
  const id = randomUUID();
  const ack = await page.evaluate(async ({ base, id }) => {
    const { user } = await (await fetch("/api/auth/get-session")).json();
    const { fingerprint } = await (await fetch(base + "/status")).json();
    const response = await fetch(base + "/alignment-attempts", {
      method: "POST", headers: { "Content-Type": "application/json", "X-VH-Alignment": "1" },
      body: JSON.stringify({ id, userId: user.id, fingerprint, startedAtMs: Date.now() - 1200,
        elapsedMs: 1200, revision: 1, mode: "quest", status: "interrupted", roomId: null,
        features: ["app-version:0.7.1"], snapshots: [], events: [
          { atMs: 1000, kind: "xr", detail: "focus_lost" },
          { atMs: 1200, kind: "room", detail: "wrong_floor_above" },
        ] }),
    });
    return { status: response.status, body: await response.json() };
  }, { base, id });
  expect(ack).toEqual({ status: 200, body: { id, revision: 1 } });
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("button", { name: "Alignment reports", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Alignment reports" });
  await dialog.getByRole("button", { name: /Headset session.*Tracking interrupted/ }).first().click();
  await expect(dialog.getByText(/Focus lost/)).toBeVisible();
  await expect(dialog.getByText(/Wrong floor above/)).toBeVisible();
});

test("a failed Quest alignment opens as a private, reviewable plan",async ({page})=>{
  const base="/api/house-model/"+manifest.modelId;
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  expect((await page.request.get(base+"/alignment-attempts")).status()).toBe(401);
  await login(page,"marja",{next:"/house"});
  const room=manifest.rooms[0]!;
  const id=randomUUID();
  const status=await page.evaluate(async({base,id,roomId})=>{
    const {user}=await (await fetch("/api/auth/get-session")).json();
    const {fingerprint}=await (await fetch(base+"/status")).json();
    const result=await fetch(base+"/alignment-attempts",{method:"POST",headers:{"Content-Type":"application/json","X-VH-Alignment":"1"},
      body:JSON.stringify({id,userId:user.id,fingerprint,startedAtMs:Date.now()-1500,elapsedMs:1500,revision:1,
        mode:"mr",status:"ended",roomId,features:["plane-detection"],events:[{atMs:1000,kind:"paired-wall",detail:"Fixture wall pairing could not be verified."}],
        snapshots:[{atMs:900,space:0,roomId,viewer:[1,1.6,1],floor:{y:0,source:"plane",outline:[[0,0],[3,0],[3,2],[0,2]]},
          walls:[],landmarks:[{kind:"door",center:[1,1,0],height:2,width:.9}],traces:[],diagnosis:null}]})});
    return result.status;
  },{base,id,roomId:room.id});
  expect(status).toBe(200);
  await page.getByRole("button",{name:"View",exact:true}).click();
  await page.getByRole("button",{name:"Alignment reports",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Alignment reports"});
  await dialog.getByRole("button",{name:/Ended before alignment/}).first().click();
  await expect(dialog.getByRole("img",{name:/Recorded headset geometry/})).toBeVisible();
  await expect(dialog.getByRole("img",{name:"Model room footprint"})).toBeVisible();
  await expect(dialog.getByText(/Green doors \(1\)/)).toBeVisible();
  await dialog.getByText("Attempt timeline").click();
  await expect(dialog.getByText(/Fixture wall pairing could not be verified/)).toBeVisible();
});
