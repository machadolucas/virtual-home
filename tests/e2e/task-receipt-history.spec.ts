import { expect, test } from "@playwright/test";
import { localDateOf } from "@/domain/time";
import { login, nextClientIp } from "./fixtures";

test.use({ serviceWorkers: "block" });

for (const source of ["Today", "Equipment"] as const) {
  test(`follow the recorded outcome into History and return to ${source}`, async ({ page }) => {
    await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
    await login(page, "lucas", { next: "/tasks/new" });
    const create = page.getByRole("dialog", { name: "Add work", exact: true });
    const title = `Receipt fixture ${source} ${Date.now()}`;
    await create.getByLabel(/^What needs doing/).fill(title);
    await create.getByRole("combobox", { name: /^What it is attached to/ }).click();
    await page.getByRole("option", { name: /Yard lamp/ }).click();
    await create.getByLabel(/^Due date/).fill(localDateOf(Date.now(), "Europe/Helsinki"));
    await create.getByRole("button", { name: "Create task", exact: true }).click();
    const task = page.getByRole("dialog", { name: "Task", exact: true });
    await expect(task.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const taskPath = new URL(page.url()).pathname;

    const origin = source === "Today" ? "/today?queue=attention" : "/equipment?q=Yard";
    await page.goto(origin);
    const equipment = page.getByRole("dialog", { name: "Equipment", exact: true });
    const parked = page.getByRole("dialog", { name: "New equipment", exact: true });
    const draftName = `Unsaved equipment for ${title}`;
    if (source === "Equipment") {
      await page.getByRole("link", { name: "Add equipment", exact: true }).press("Enter");
      await parked.getByRole("textbox", { name: /^Name/ }).fill(draftName);
      await parked.getByRole("button", { name: "Close", exact: true }).click();
      await expect(page).toHaveURL(origin);
      await page.getByRole("link", { name: /^Yard lamp\b/ }).click();
      await equipment.getByRole("tab", { name: "Maintenance", exact: true }).press("Enter");
      const currentWork = equipment.getByRole("list", { name: "Open tasks", exact: true }).getByRole("link", { name: title, exact: true });
      await expect(currentWork).toHaveAccessibleDescription(/Due today/);
      await expect(equipment.getByRole("link", { name: title, exact: true })).toHaveCount(1);
    }
    await page.getByRole("link", { name: title, exact: true }).press("Enter");
    const link = task.getByRole("link", { name: "View in History", exact: true });
    await expect(link).toHaveCount(0);
    await task.getByRole("button", { name: "Complete…", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Record work", exact: true });
    if (source === "Equipment") {
      await form.getByRole("button", { name: "Change details or add notes" }).click();
      await form.getByRole("combobox", { name: "How did it go", exact: true }).click();
      await page.getByRole("option", { name: "Partly done", exact: true }).click();
    }
    await form.getByRole("button", { name: "Record completion", exact: true }).press("Enter");
    await expect(link).toBeVisible();
    await expect(task.getByRole("heading", { name: "Recorded work", exact: true })).toBeInViewport();
    await expect(task.getByRole("button", { name: "Close", exact: true })).toBeInViewport();
    await expect(task.getByRole("button", { name: "Void this completion", exact: true })).toBeHidden();
    const actions = task.getByText("Receipt actions", { exact: true });
    await actions.press("Enter");
    await expect(task.getByRole("button", { name: "Add receipt to project", exact: true })).toBeVisible();
    await expect(task.getByRole("button", { name: "Void this completion", exact: true })).toBeVisible();
    await actions.press("Enter");
    const anchor = await link.locator('xpath=ancestor::div[starts-with(@id,"completion-")][1]').getAttribute("id");
    expect(anchor).toMatch(/^completion-.+/);
    const recordPath = `/history/completions/${anchor!.slice("completion-".length)}`;
    await expect(link).toHaveAttribute("href", recordPath);
    await link.press("Enter");
    const receipt = page.getByRole("dialog", { name: "Recorded completion", exact: true });
    await expect(receipt.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(receipt.getByRole("link", { name: "Open maintenance task" })).toHaveAttribute("href", `${taskPath}#${anchor}`);
    await page.goBack();
    await expect(page).toHaveURL(taskPath);
    await expect(link).toBeVisible();
    if (source === "Equipment") {
      await page.goBack();
      await expect(equipment.getByRole("tab", { name: "Maintenance", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(equipment.getByRole("list", { name: "Open tasks" }).getByRole("link", { name: title, exact: true })).toHaveCount(0);
      const past = equipment.locator("details").filter({ has: page.locator("summary", { hasText: "Past one-time work" }) });
      await past.locator("summary").press("Enter");
      const saved = past.getByRole("link", { name: new RegExp(title + ".*Partly done") });
      await expect(saved).toHaveAttribute("href", recordPath);
      const planPath = await past.getByRole("link", { name: `View plan for ${title}`, exact: true }).getAttribute("href");
      expect(planPath).toBeTruthy();
      const planPage = await page.context().newPage();
      await planPage.goto(planPath!);
      await expect(planPage.getByRole("link", { name: "Partly done · View in History" })).toHaveAttribute("href", recordPath);
      await planPage.close();
      await page.goForward();
      await expect(link).toBeVisible();
    }
    await link.press("Enter");
    await receipt.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(page).toHaveURL(origin);

    if (source === "Equipment") {
      await page.getByRole("link", { name: "Add equipment", exact: true }).press("Enter");
      await expect(parked.getByRole("textbox", { name: /^Name/ })).toHaveValue(draftName);
    } else {
      await page.goto(taskPath);
      await link.press("Enter");
      await expect(receipt.getByRole("heading", { name: title, exact: true })).toBeVisible();
      await receipt.getByRole("button", { name: "Close", exact: true }).press("Enter");
      await expect(page).toHaveURL("/today");
    }
  });
}
