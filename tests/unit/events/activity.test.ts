import { expect, it, vi } from "vitest";
import { subscribeHouseholdActivity } from "@/features/events/householdActivity";

it("shares an activity stream, refreshes on reconnect and releases the final subscription", () => {
  const sockets: Stream[] = [];
  class Stream extends EventTarget {
    close = vi.fn();
    constructor(url: string) {
      super();
      expect(url).toBe("/api/events?view=activity");
      sockets.push(this);
    }
  }
  vi.stubGlobal("EventSource", Stream);
  const bell = vi.fn(), editor = vi.fn();
  const leaveBell = subscribeHouseholdActivity(bell);
  const leaveEditor = subscribeHouseholdActivity(editor);
  try {
    expect(sockets).toHaveLength(1);
    const stream = sockets[0]!;
    stream.dispatchEvent(new Event("open"));
    expect(bell).not.toHaveBeenCalled();
    stream.dispatchEvent(new Event("activity"));
    expect(bell).toHaveBeenCalledOnce();
    expect(editor).toHaveBeenCalledOnce();
    leaveBell();
    stream.dispatchEvent(new Event("open"));
    expect(editor).toHaveBeenCalledTimes(2);
    expect(bell).toHaveBeenCalledOnce();
    expect(stream.close).not.toHaveBeenCalled();
    leaveEditor();
    expect(stream.close).toHaveBeenCalledOnce();
  } finally { leaveBell(); leaveEditor(); vi.unstubAllGlobals(); }
});
