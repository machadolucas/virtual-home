export type ToastTone = "info" | "success" | "warning" | "error";

export interface ToastInput {
  title: string;
  /** One extra line. Keep it short; long text belongs on the page. */
  description?: string;
  tone?: ToastTone;
  /** Milliseconds before auto-dismiss. `0` keeps it until dismissed. */
  duration?: number;
  /** A single undo/retry affordance. */
  action?: { label: string; onClick: () => void };
}

export interface ToastItem extends ToastInput {
  id: string;
  tone: ToastTone;
  duration: number;
}

const LIMIT = 4;

/** Repeated confirmations can share a slot. Keep explanatory or actionable outcomes separate. */
export function routineSuccess(item: ToastItem): boolean {
  return item.tone === "success" && item.duration > 0 && !item.action && !item.description;
}

function priority(item: ToastItem): number {
  if (item.action || item.duration <= 0 || item.tone === "error") return 3;
  if (item.tone === "warning") return 2;
  return routineSuccess(item) ? 0 : 1;
}

export function enqueueToast(items: readonly ToastItem[], item: ToastItem): readonly ToastItem[] {
  const kept = routineSuccess(item) ? items.filter(existing => !routineSuccess(existing)) : items;
  const next = [...kept, item];
  if (next.length <= LIMIT) return next;
  // Include the incoming toast. A routine confirmation cannot displace a warning or an Undo.
  const ranks = next.map(priority);
  next.splice(ranks.indexOf(Math.min(...ranks)), 1);
  return next;
}

/** Each action owns its failures. Concurrent submissions can finish in either order. */
export function createErrorToasts(dismiss: (id: string) => void) {
  let ids: readonly string[] = [];
  return {
    remember(id: string) {
      ids = [...ids, id].slice(-LIMIT);
    },
    clear() {
      for (const id of ids) dismiss(id);
      ids = [];
    },
    /** A reply only supersedes errors that already existed when this request began. */
    capturePrevious() {
      const previous = ids;
      return () => {
        for (const id of previous) dismiss(id);
        ids = ids.filter(id => !previous.includes(id));
      };
    },
  };
}
