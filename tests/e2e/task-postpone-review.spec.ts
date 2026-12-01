import { expect, test } from "@playwright/test";
import { addDaysLocal, localDateOf } from "../../src/domain/time";
import { loggedIn, login, nextClientIp } from "./fixtures";

test("two members can review competing due dates without losing the open proposal", async ({ page, browser }) => {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": nextClientIp() });
  await login(page, "lucas", { next: "/plans/new" });
  const due = localDateOf(Date.now(), "Europe/Helsinki");
  const title = `Shared schedule fixture ${test.info().project.name} ${Date.now()}`;
  await page.getByLabel(/^What needs doing/).fill(title);
  await page.getByRole("combobox", { name: /^What it is attached to/ }).click();
  await page.getByRole("option", { name: /Yard lamp/ }).click();
  await page.getByRole("radio", { name: /^Once only/ }).check();
  await page.getByLabel(/^Due date/).fill(due);
  await page.getByRole("button", { name: "Create the plan", exact: true }).click();
  await page.getByRole("dialog", { name: "Maintenance plan", exact: true })
    .locator('a[href^="/tasks/"]:visible').first().click();
  const task = page.getByRole("dialog", { name: "Task", exact: true });
  await task.getByRole("button", { name: "Postpone", exact: true }).click();
  const proposal = page.getByRole("dialog", { name: "Postpone this task" });
  const date = proposal.getByLabel(/^New due date/);
  const reason = proposal.getByLabel(/^Why/);
  const save = proposal.getByRole("button", { name: "Postpone", exact: true });
  await date.fill(addDaysLocal(due, 4));
  await reason.fill("The replacement arrives on this date");
  const other = await loggedIn(browser, "marja", { next: new URL(page.url()).pathname });
  try {
    await other.page.getByRole("dialog", { name: "Task", exact: true }).getByRole("button", { name: "Postpone", exact: true }).click();
    const first = other.page.getByRole("dialog", { name: "Postpone this task" });
    await first.getByLabel(/^New due date/).fill(addDaysLocal(due, 2));
    await first.getByRole("button", { name: "Postpone", exact: true }).click();
    await expect(first).toBeHidden();
    await save.click();
    await expect(proposal.getByRole("alert")).toContainText("Someone changed the due date");
    await expect(date).toHaveValue(addDaysLocal(due, 4));
    await expect(reason).toHaveValue("The replacement arrives on this date");
    await proposal.getByRole("button", { name: /^Move to / }).click();
    await expect(proposal).toBeHidden();
    await other.page.reload();
    await expect(other.page.getByRole("dialog", { name: "Task", exact: true })).toContainText("The replacement arrives on this date");
  } finally {
    await other.context.close();
  }
});
