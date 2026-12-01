import { expect, test } from "@playwright/test";
import { disableServiceWorkerRegistration, openHouseSession, vh } from "./helpers/house";
import { login, nextClientIp } from "./fixtures";

test("scoped browsing keeps navigation separate from selection and exposes creation",async({browser},info)=>{
 const {context,page}=await openHouseSession(browser);
 try{
  if(info.project.name.includes("phone"))await page.getByRole("button",{name:"Browse / Add",exact:true}).click();
  await expect(page.getByRole("button",{name:"Add",exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Browse Fixture house",exact:true})).toBeVisible();
  const pose=await vh(page).camera();
  await page.getByRole("button",{name:"Browse Fixture house",exact:true}).click();
  expect((await vh(page).camera()).position).toEqual(pose.position);
  await page.getByRole("button",{name:"Browse Lower floor",exact:true}).click();
  await expect(page.getByRole("navigation",{name:"House location"})).toContainText("Lower floor");
  await page.getByRole("button",{name:"Add",exact:true}).click();
  for(const name of ["Equipment","Furniture","Tree","Pipe, duct or cable","Inlet or endpoint","Note or measurement"]) await expect(page.getByRole("button",{name,exact:true}).last()).toBeVisible();
  await page.getByRole("button",{name:"Tree",exact:true}).click();
  await page.getByLabel("Tree name",{exact:true}).fill(`Draft tree ${info.project.name}`);
  await page.getByRole("button",{name:"Place tree",exact:true}).click();
  await expect(page.getByRole("button",{name:"Save placement",exact:true})).toBeVisible();
  expect(await vh(page).placementDraft()).not.toBeNull();
  await expect(page.getByLabel("Tree height (m)",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Cancel (Esc)",exact:true}).click();
  expect(await vh(page).placementDraft()).toBeNull();
  await page.screenshot({path:test.info().outputPath("house-browser.png")});
 }finally{await context.close();}
});

test("normal browsing clears selection and View has no nested tabs",async({browser},info)=>{
 test.skip(info.project.name.includes("phone"),"Desktop canvas pointer assertion");
 const {context,page}=await openHouseSession(browser);
 try{
  await page.getByRole("button",{name:"Browse Fixture house",exact:true}).click();
  await page.getByRole("button",{name:"Browse Lower floor",exact:true}).click();
  await page.getByRole("list",{name:"House items"}).getByRole("button").first().click();
  await expect(page.getByRole("complementary",{name:"Inspector",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Close inspector",exact:true}).click();
  await expect(page.getByRole("complementary",{name:"Inspector",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"View",exact:true}).click();
  const view=page.getByRole("dialog",{name:"View settings",exact:true});
  await expect(view).toBeVisible();
  await expect(view.getByRole("tablist")).toHaveCount(0);
  for(const name of ["Visibility","Cut and separation","Lighting","Appearance","Advanced"])await expect(view.getByText(name,{exact:true})).toBeVisible();
 }finally{await context.close();}
});

test("whole-property search finds room contents and Outside opens its own scope", async ({ page, isMobile }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await disableServiceWorkerRegistration(page);
  await page.route("**/api/house-model/fixture-house/placements", (route) => route.fulfill({
    json: { placements: [{
      id: "property-search-placement", modelId: "fixture-house", equipmentId: "property-search-device",
      name: "Water sensor", floorId: "f-lower", roomId: "r-l-a", surfaceId: null,
      position: [1.5, 1, 1.5], rotationYDeg: 0, mount: { kind: "free", height: 1 },
      symbol: "sensor", category: "other", entityId: null, linkedEntities: [], locationNote: "", photoId: null,
    }] },
  }));
  await page.route("**/api/house-model/fixture-house/furnishings", (route) => route.fulfill({
    json: { furnishings: [{
      id: "property-search-furniture", modelId: "fixture-house", kind: "chair", name: "Reading chair",
      floorId: "f-lower", roomId: "r-l-a", position: [1, 0, 1], rotationYDeg: 0,
      widthM: 0.6, depthM: 0.6, heightM: 1,
    }] },
  }));
  await login(page, "lucas", { next: "/house" });
  if (isMobile) await page.getByRole("button", { name: "Browse / Add", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search the property", exact: true });
  const list = page.getByRole("list", { name: "House items", exact: true });
  await search.fill("huone a");
  await expect(list.getByRole("button", { name: /^Water sensor .*Room A$/ })).toBeVisible();
  await expect(list.getByRole("button", { name: /^Reading chair .*Room A$/ })).toBeVisible();
  await list.getByRole("button", { name: "Browse Room A", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(page.getByRole("navigation", { name: "House location" })).toContainText("Room A");
  await page.getByRole("button", { name: "Equipment", exact: true }).click();
  await expect(list.getByRole("button", { name: /^Water sensor/ })).toBeVisible();
  await expect(list.getByRole("button", { name: /^Reading chair/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Rooms", exact: true }).click();
  await page.getByRole("button", { name: "Property", exact: true }).click();
  await list.getByRole("button", { name: "Browse Outside", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "House location" })).toContainText("Outside");
  await expect(page.getByRole("dialog", { name: "Selected item", exact: true })).toHaveCount(0);
});

test("the House search shortcut opens a collapsed browser and F6 skips hidden panels", async ({ page, isMobile }) => {
  test.skip(isMobile, "The desktop layout has separately focusable House regions.");
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/house" });
  const browser = page.getByRole("complementary", { name: "Property browser" });
  const canvas = page.getByRole("application", { name: "House 3D view" });
  const search = browser.getByRole("searchbox", { name: "Search the property", exact: true });
  await search.fill("Room A");
  await browser.getByRole("list", { name: "House items" }).getByRole("button", { name: /^Room A / }).click();
  const closeInspector = page.getByRole("button", { name: "Close inspector", exact: true });
  await expect(closeInspector).toBeVisible();
  await browser.getByRole("button", { name: "Collapse house browser", exact: true }).click();
  await expect(browser).toBeHidden();
  await canvas.focus();
  await canvas.press("Shift+F6");
  await expect(closeInspector).toBeFocused();
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await page.keyboard.press("F6");
  await expect(canvas).toBeFocused();
});
