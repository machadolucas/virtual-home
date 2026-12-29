import { expect, test } from "@playwright/test";
import { localDateOf } from "@/domain/time";
import { syntheticPdf } from "../helpers/pdf";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("offer the unit already filed with a PDF and allow an explicit alternative", async ({ page }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/documents" });
  const name = `Service invoice ${Date.now()}.pdf`;
  await page.getByLabel("Choose document", { exact: true }).setInputFiles({
    name, mimeType: "application/pdf", buffer: syntheticPdf([name]),
  });
  const reader = page.getByRole("dialog", { name: "Document", exact: true });
  await reader.getByText("Link to equipment or project", { exact: true }).press("Enter");
  await reader.getByRole("combobox", { name: "Equipment or project", exact: true }).click();
  await page.getByRole("option", { name: /^Yard lamp Equipment\b/ }).click();
  await reader.getByRole("button", { name: "Link file", exact: true }).press("Enter");
  await expect(reader.getByRole("region", { name: "Linked records" }).getByRole("link", { name: "Yard lamp" })).toBeVisible();
  await reader.getByRole("button", { name: "Use in a service record" }).press("Enter");
  const suggestion = reader.getByRole("button", { name: "Use this equipment" });
  await suggestion.press("Enter");
  const records = reader.getByRole("list", { name: "Linked records", exact: true });
  await expect(records).toContainText("Yard lamp");
  await records.getByRole("button", { name: /Remove equipment link/ }).press("Enter");
  await expect(reader.getByRole("combobox", { name: /^Equipment, booking or completed work/ })).toBeVisible();
  await suggestion.press("Enter");
  await reader.getByRole("button", { name: "Save service record" }).press("Enter");
  await expect(reader.getByRole("button", { name: "Edit service record" })).toBeVisible();
  await expect(reader.getByRole("link", { name: "Yard lamp", exact: true }).first()).toBeVisible();
});

test("pick a booking in Documents, recover changed choices and use the proposed issuer", async ({ page }, info) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  const stamp = `${info.project.name}-${Date.now()}`;
  const provider = `Booking office ${stamp}`;
  const title = `Service fixture ${stamp}`;
  await login(page, "marja", { next: "/providers/new" });
  const add = page.getByRole("dialog", { name: "Add provider", exact: true });
  await add.getByRole("textbox", { name: /^Name/ }).fill(provider);
  await add.getByRole("button", { name: "Save provider" }).press("Enter");
  await expect(page.getByRole("dialog", { name: "Provider", exact: true }).getByRole("heading", { name: provider, exact: true })).toBeVisible();
  const providerPath = new URL(page.url()).pathname;
  await page.goto("/tasks/new");
  const create = page.getByRole("dialog", { name: "Add work", exact: true });
  await create.getByLabel(/^What needs doing/).fill(title);
  await create.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await create.getByRole("button", { name: "Create task", exact: true }).press("Enter");
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Book a professional", exact: true }).press("Enter");
  const book = page.getByRole("dialog", { name: "Book a professional", exact: true });
  await book.getByRole("combobox", { name: /^Provider/ }).click();
  await page.getByRole("option", { name: provider, exact: true }).click();
  await book.getByRole("radio", { name: /^Appointment agreed/ }).check();
  await book.getByLabel(/^Appointment date/).fill(localDateOf(Date.now(), "Europe/Helsinki"));
  await book.getByRole("button", { name: "Record appointment", exact: true }).press("Enter");
  await expect(task.getByText(/Appointment agreed with/)).toBeVisible();

  await page.goto("/documents");
  // A parked tab saw an earlier revision. Return that snapshot just once.
  await page.route("**/api/service-record/targets", async route => {
    const response = await route.fetch();
    const json = await response.json();
    const booking = json.bookings.find((item: { name: string }) => item.name.includes(title));
    booking.visit.updatedAtMs--;
    await route.fulfill({ response, json });
  }, { times: 1 });
  await page.getByRole("button", { name: "New service record", exact: true }).click();
  const pick = async () => {
    await page.getByRole("combobox", { name: /^Equipment, booking or completed work/ }).click();
    await page.getByRole("searchbox", { name: "Search options" }).fill(title);
    await page.getByRole("option", { name: new RegExp(title) }).click();
    await expect(page.getByRole("list", { name: "Linked records" })).toContainText("Yard lamp");
    await expect(page.getByText(`Booked with ${provider}`, { exact: true })).toBeVisible();
  };
  await pick();
  const number = `Paper-${stamp}`;
  const invoice = page.getByLabel("Document number", { exact: true });
  await invoice.fill(number);
  await page.getByText("More details", { exact: true }).click();
  const issuer = page.getByRole("combobox", { name: "Provider", exact: true });
  await expect(issuer).toContainText("None");
  const save = page.getByRole("button", { name: "Save service record", exact: true });
  await save.click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("This visit changed");
  await page.getByRole("button", { name: "Refresh choices" }).click();
  await pick();
  await expect(invoice).toHaveValue(number);
  await page.getByRole("button", { name: "Use as issuer", exact: true }).click();
  await expect(issuer).toContainText(provider);
  await save.click();
  const saved = page.getByRole("dialog", { name: "Document", exact: true });
  await expect(saved.getByRole("heading", { name: number, exact: true })).toBeVisible();
  await expect(saved.getByRole("link", { name: "Yard lamp", exact: true })).toBeVisible();
  await expect(saved.getByRole("link", { name: provider, exact: true })).toHaveAttribute("href", providerPath);
});
