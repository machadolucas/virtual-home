/** Share one invalidation stream between the notification bell, open list and active editor. */
const listeners = new Set<() => void>();
let source: EventSource | null = null;

export function subscribeHouseholdActivity(listener: () => void): () => void {
  listeners.add(listener);
  if (!source && typeof EventSource !== "undefined") {
    const stream = new EventSource("/api/events?view=activity");
    source = stream;
    let opened = false;
    const notify = () => {
      if (source === stream) for (const fn of listeners) fn();
    };
    stream.addEventListener("activity", notify);
    stream.addEventListener("resync", notify);
    stream.addEventListener("open", () => {
      if (opened) notify();
      opened = true;
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      source?.close();
      source = null;
    }
  };
}
