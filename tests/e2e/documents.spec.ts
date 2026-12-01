import { expect, test } from "@playwright/test";
import { login, nextClientIp } from "./fixtures";
import { syntheticPdf } from "../helpers/pdf";
test("PDF documents stay inline with page search, zoom and fullscreen", async ({page}) => {
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/documents"});
  await page.getByLabel("Choose document",{exact:true}).setInputFiles({name:"Synthetic manual.pdf",mimeType:"application/pdf",buffer:syntheticPdf()});
  await expect(page).toHaveURL(/\/documents\/.+/);
  const record=page.getByRole("dialog",{name:"Document",exact:true});
  const canvas = record.getByLabel("PDF page 1");
  await expect(canvas).toBeVisible();
  await expect(record.getByText("Page 1 / 2",{exact:true})).toBeVisible();
  await record.getByRole("button",{name:"Next",exact:true}).click();
  await expect(record.getByLabel("PDF page 2")).toBeVisible();
  await record.getByLabel("Find text in PDF").fill("equipment");
  await record.getByRole("button",{name:"Find next",exact:true}).click();
  await expect(record.getByText("Found on page 1")).toBeVisible();
  await record.getByRole("button",{name:"Zoom in",exact:true}).click();
  await record.getByRole("button",{name:"Fullscreen",exact:true}).click();
  await expect(record.getByRole("button",{name:"Exit fullscreen",exact:true})).toBeVisible();
  await record.getByRole("button",{name:"Exit fullscreen",exact:true}).click();
  await record.getByRole("button",{name:"Edit document details",exact:true}).click();
  await record.getByLabel("Title",{exact:true}).fill("Synthetic searchable manual");
  await record.getByRole("button",{name:"Save changes",exact:true}).click();
  await expect(record.getByRole("heading",{name:"Synthetic searchable manual",exact:true})).toBeVisible();
});

test("the documents library unloads offscreen PDF thumbnails and recreates them on return", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const prefix = `Viewport manual ${Date.now()}`;
  for (let index = 1; index <= 10; index++) {
    const response = await page.request.post("/api/upload", {
      multipart: {
        file: { name: `${prefix} ${index}.pdf`, mimeType: "application/pdf", buffer: syntheticPdf([`${prefix} ${index}`]) },
      },
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto(`/documents?q=${encodeURIComponent(prefix)}`);
  const top = page.getByRole("link", { name: `${prefix} 10.pdf PDF`, exact: true });
  const bottom = page.getByRole("link", { name: `${prefix} 1.pdf PDF`, exact: true });
  const topCanvas = top.locator("canvas");
  const bottomCanvas = bottom.locator("canvas");
  await top.scrollIntoViewIfNeeded();
  await expect(topCanvas).toHaveAttribute("width", /^\d+$/);
  await expect(top.locator(".textLayer")).toHaveCount(0);
  await bottom.scrollIntoViewIfNeeded();
  await expect(bottomCanvas).toHaveAttribute("width", /^\d+$/);
  await expect(topCanvas).toHaveCount(0);
  await top.scrollIntoViewIfNeeded();
  await expect(topCanvas).toHaveAttribute("width", /^\d+$/);
  await expect(bottomCanvas).toHaveCount(0);
});

test("equipment documents link back to a fileless service record", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const documentNumber = `Service note ${Date.now()}`;
  const note = "Checked the fixture and recorded the result without an attachment.";
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  await page.getByLabel("Document number", { exact: true }).fill(documentNumber);
  await page.getByRole("main").locator("select[name=assetId]").selectOption({ label: "Yard lamp" });
  await page.getByLabel("Notes", { exact: true }).fill(note);
  await page.getByRole("button", { name: "Save service record", exact: true }).click();
  const service = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(service.getByRole("heading", { name: documentNumber, exact: true })).toBeVisible();
  const serviceUrl = page.url();

  await service.getByRole("link", { name: "Yard lamp", exact: true }).click();
  const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
  await equipment.getByRole("tab", { name: "Documents", exact: true }).click();
  await equipment.getByRole("link", { name: documentNumber, exact: true }).click();
  await expect(page).toHaveURL(serviceUrl);
  await expect(service.getByText(note, { exact: true })).toBeVisible();
});

test("a service record waits for its attached file before saving", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const documentNumber = `Upload in progress ${Date.now()}`;
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  const number = page.getByLabel("Document number", { exact: true });
  await number.fill(documentNumber);
  await page.getByRole("main").locator("select[name=assetId]").selectOption({ label: "Yard lamp" });
  const save = page.getByRole("button", { name: "Save service record", exact: true });

  const upload = Promise.withResolvers<void>();
  await page.route("**/api/upload", async (route) => {
    await upload.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await page.getByLabel("Choose service document file", { exact: true }).setInputFiles({
      name: `${documentNumber}.pdf`,
      mimeType: "application/pdf",
      buffer: syntheticPdf([documentNumber]),
    });
    await expect(page.getByText("Uploading file. You can save when it finishes.", { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    await number.press("Enter");
    await expect(page).toHaveURL(/\/documents$/);
  } finally {
    upload.resolve();
  }
  await expect(page.getByText("File attached", { exact: true })).toBeVisible();
  await save.click();
  const service = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(service.getByRole("heading", { name: documentNumber, exact: true })).toBeVisible();
  await expect(service.getByText("Page 1 / 1", { exact: true })).toBeVisible();
});

test("record documents retain drafts through close and browser history", async ({page})=>{
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/documents"});
  await page.getByLabel("Choose document",{exact:true}).setInputFiles({name:"Guard manual.pdf",mimeType:"application/pdf",buffer:syntheticPdf(["Unsaved guard fixture"])});
  await expect(page).toHaveURL(/\/documents\/.+/);
  const href=page.url();
  const record=page.getByRole("dialog",{name:"Document",exact:true});
  await record.getByRole("button",{name:"Edit document details",exact:true}).click();
  await record.getByLabel("Title",{exact:true}).fill("Still editing");
  await expect(page.locator(".record-content canvas")).toHaveCount(1);
  await record.getByRole("button",{name:"Close",exact:true}).click();
  await expect(record).toBeHidden();
  await expect(page.locator(".record-content canvas")).toHaveCount(0);
  await expect(page).toHaveURL(/\/documents$/);
  await page.goForward();
  await expect(page).toHaveURL(href);
  await expect(record.getByLabel("Title",{exact:true})).toHaveValue("Still editing");
  await record.getByRole("button",{name:"Save changes",exact:true}).click();
  await expect(record.getByRole("heading",{name:"Still editing",exact:true})).toBeVisible();
});

test("direct equipment editor opens over hub, closes with its draft and reopens",async({page})=>{
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/equipment/new"});
  const record=page.getByRole("dialog",{name:"New equipment",exact:true});
  const name=record.getByRole("textbox",{name:/^Name/}).first();
  await name.fill(`Guarded equipment ${Date.now()}`);
  await record.getByRole("button",{name:"Close",exact:true}).click();
  await expect(page).toHaveURL(/\/equipment$/);
  await expect(record).toBeHidden();
  await page.getByText("1 unsaved draft",{exact:true}).click();
  await page.getByRole("link",{name:"New equipment",exact:true}).click();
  await expect(name).toHaveValue(/Guarded equipment/);
  await record.getByRole("group",{name:"Equipment form actions"}).getByRole("button",{name:"Add the equipment",exact:true}).click();
  await expect(page).toHaveURL(/\/equipment\/(?!new)[^/]+$/);
  await expect(page.getByRole("dialog",{name:"Equipment",exact:true})).toBeVisible();
  const created=page.url();
  await page.goBack();
  await expect(page).toHaveURL(/\/equipment\/new$/);
  await expect(record.getByRole("textbox",{name:/^Name/}).first()).toHaveValue("");
  await page.goForward();await expect(page).toHaveURL(created);
  await page.reload();
  await expect(page.getByRole("dialog",{name:"Equipment",exact:true})).toBeVisible();
  await page.getByRole("dialog",{name:"Equipment",exact:true}).getByRole("button",{name:"Close",exact:true}).click();
  await expect(page).toHaveURL(/\/equipment$/);
});

test("phone sheets retain unfinished route text and release focus on close",async({page,isMobile})=>{
  test.skip(!isMobile,"Phone sheet behavior.");
  await page.context().setExtraHTTPHeaders({"x-forwarded-for":nextClientIp()});
  await login(page,"lucas",{next:"/house"});
  await expect(page.getByTestId("vh-phone-workspace")).toBeVisible();
  await page.getByRole("button",{name:"Browse / Add",exact:true}).click();
  const details=page.getByRole("dialog",{name:"Browse and add",exact:true});
  await details.getByRole("button",{name:"Add",exact:true}).click();
  await details.getByRole("button",{name:"Pipe, duct or cable",exact:true}).click();
  await details.getByRole("button",{name:"New route",exact:true}).click();
  const name=details.getByRole("textbox",{name:"Name",exact:true});
  await name.fill("Unfinished pipe name");
  await details.getByRole("button",{name:"Close",exact:true}).click();
  await expect(details).toBeHidden();
  await expect(page.getByRole("button",{name:"Browse / Add",exact:true})).toBeFocused();
  await page.getByRole("button",{name:"View",exact:true}).click();
  const view=page.getByRole("dialog",{name:"View settings",exact:true});
  await expect(view).toBeVisible();
  await view.getByRole("button",{name:"Close",exact:true}).click();
  await page.getByRole("button",{name:"Browse / Add",exact:true}).click();
  await expect(details.getByRole("textbox",{name:"Name",exact:true})).toHaveValue("Unfinished pipe name");
  await details.getByRole("button",{name:"Close",exact:true}).click();
});
