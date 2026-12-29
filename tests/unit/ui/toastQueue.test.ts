import { expect, it, vi } from "vitest";
import { createErrorToasts, enqueueToast, routineSuccess, type ToastItem } from "@/ui/toastQueue";

function item(id: string, extra: Partial<ToastItem> = {}): ToastItem {
  return { id, title: id, tone: "success", duration: 3500, ...extra };
}

const undo = item("undo", { action: { label: "Undo", onClick: () => {} } });
const failed = item("failed", { tone: "error", duration: 0 });
const warning = item("warning", { tone: "warning" });
const details = item("details", { description: "Review the new location." });

it("replaces a transient confirmation and keeps the new identity and timeout", () => {
  const before = [item("linked"), warning];
  const reminder = item("reminder", { duration: 2300 });
  const after = enqueueToast(before, reminder);
  expect(after).toEqual([warning, reminder]);
  expect(before[0]?.id).toBe("linked");
  expect(after.filter(routineSuccess)).toEqual([reminder]);
});

it("preserves explanations, sticky successes and actions across fast saves", () => {
  const pinned = item("pinned", { duration: 0 });
  let queue: readonly ToastItem[] = [details, pinned, undo];
  for (let i = 0; i < 30; i++) queue = enqueueToast(queue, item(String(i)));
  expect(queue).toEqual([details, pinned, undo, item("29")]);
});

it("drops a routine success before an error, warning or action even when it arrives last", () => {
  const before = [failed, undo, warning, details];
  expect(enqueueToast(before, item("saved"))).toEqual(before);
  const next = item("error", { tone: "error" });
  expect(enqueueToast([failed, undo, item("saved"), warning], next)).toEqual([failed, undo, warning, next]);
  expect(enqueueToast(before, next)).toEqual([failed, undo, warning, next]);
});

it("keeps the most recent four if all failures need attention", () => {
  let queue: readonly ToastItem[] = [];
  for (let i = 0; i < 50; i++) queue = enqueueToast(queue, item(String(i), { tone: "error", duration: 0 }));
  expect(queue.map(toast => toast.id)).toEqual(["46", "47", "48", "49"]);
});

it("a late success cannot dismiss a newer error from a parallel request or another editor", () => {
  const visible = new Set(["older", "newer", "other"]);
  const action = createErrorToasts(id => visible.delete(id));
  const other = createErrorToasts(id => visible.delete(id));
  other.remember("other");
  action.remember("older");
  const slowReply = action.capturePrevious();
  const fastReply = action.capturePrevious();
  fastReply();
  action.remember("newer");
  slowReply();
  expect([...visible]).toEqual(["newer", "other"]);
  action.clear();
  expect([...visible]).toEqual(["other"]);
  other.capturePrevious()();
  expect(visible.size).toBe(0);
});

it("bounds the errors remembered by an action and releases them on reset", () => {
  const dismiss = vi.fn();
  const action = createErrorToasts(dismiss);
  for (let i = 0; i < 200; i++) action.remember(String(i));
  action.clear();
  action.clear();
  expect(dismiss.mock.calls).toEqual([["196"], ["197"], ["198"], ["199"]]);
});
