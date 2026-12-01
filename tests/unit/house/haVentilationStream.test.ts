import { afterEach, expect, it, vi } from "vitest";
import { connectHaSse, ventilationStateKey } from "@/house/store/haSse";
import { classifyState, haStore, readEntityState, readingConnection, type HaEntityReference } from "@/house/store/haStore";

const source = new EventTarget();
class TestEventSource {
  addEventListener = source.addEventListener.bind(source);
  close() {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  haStore.getState().reset();
});

function frame(event: "hello" | "batch", items: object[]) {
  source.dispatchEvent(new MessageEvent(event, { data: JSON.stringify({ seq: 1, items }) }));
}

it("tracks bound feedback by stable identity and clears it when the replacement snapshot omits it", () => {
  vi.stubGlobal("EventSource", TestEventSource);
  const handle = connectHaSse({ entityIds: [], ventilationRegistryIds: ["fixture-supply"] });
  try {
    const key = ventilationStateKey("fixture-supply");
    const status = { topic: "integration.status", key: "ha", payload: { state: "subscribed" } };
    const state = {
      topic: "ha.state", key: "sensor.original",
      payload: { registryId: "fixture-supply", state: "45", lastUpdated: 1, lastReported: 2, observedAt: 3,
        attributes: { unit_of_measurement: "%" } },
    };
    source.dispatchEvent(new Event("open"));
    frame("hello", [status, state]);
    expect(haStore.getState().haConnected).toBe(true);
    expect(haStore.getState().entities[key]).toMatchObject({
      state: "45", unit: "%", lastUpdated: 1, lastReported: 2, observedAt: 3,
    });
    expect(haStore.getState().entities["sensor.original"]).toBeUndefined();

    frame("batch", [{ ...state, key: "sensor.renamed", payload: { ...state.payload, state: "58" } }]);
    expect(haStore.getState().entities[key]?.state).toBe("58");
    frame("batch", [{ ...status, payload: { state: "degraded" } }]);
    expect(haStore.getState().haConnected).toBe(false);
    frame("hello", [status]);
    expect(haStore.getState().entities[key]).toBeUndefined();
  } finally {
    handle.close();
  }
});

it("stops presenting a cached lamp as live while the household stream stays online", () => {
  vi.stubGlobal("EventSource", TestEventSource);
  const id = "light.fixture";
  const handle = connectHaSse({ entityIds: [id] });
  const displayed = () => {
    const store = haStore.getState();
    return classifyState(store.entities[id], readingConnection(store), 2000);
  };
  try {
    source.dispatchEvent(new Event("open"));
    const ha = { topic: "integration.status", key: "ha", payload: { state: "subscribed" } };
    const lamp = { topic: "ha.state", key: id, payload: { state: "on", lastUpdated: 1000 } };
    frame("hello", [lamp]);
    expect(displayed()).toBe("disconnected");
    frame("batch", [ha]);
    expect(displayed()).toBe("live");
    frame("batch", [{ ...ha, payload: { state: "degraded" } }]);
    expect(haStore.getState().connection).toBe("open");
    expect(haStore.getState().entities[id]?.state).toBe("on");
    expect(displayed()).toBe("disconnected");
    frame("hello", [ha, lamp]);
    expect(displayed()).toBe("live");
  } finally {
    handle.close();
  }
});

it("keeps stable readings, legacy slugs, and ventilation aliases independent during rename and removal", () => {
  vi.stubGlobal("EventSource", TestEventSource);
  const oldSlug = "sensor.shared";
  const newSlug = "sensor.original_renamed";
  const original = { entityId: oldSlug, registryId: "original" };
  const differentDevice = { entityId: oldSlug, registryId: "different" };
  const legacy = { entityId: oldSlug };
  const handle = connectHaSse({ entityIds: [oldSlug], registryIds: ["original", "different"], ventilationRegistryIds: ["original"] });
  const read = (reference: HaEntityReference) => readEntityState(haStore.getState().entities, reference)?.state;
  const feedback = () => haStore.getState().entities[ventilationStateKey("original")]?.state;
  const state = (key: string, registryId: string | null, value: string, at: number, removed = false) => ({
    topic: "ha.state", key, payload: { registryId, state: value, lastUpdated: at, observedAt: at, removed, attributes: { unit_of_measurement: "%" } },
  });
  try {
    frame("hello", [state(oldSlug, "original", "40", 1)]);
    expect(read(original)).toBe("40");
    expect(read(differentDevice)).toBeUndefined();
    expect(read(legacy)).toBe("40");

    frame("batch", [state(newSlug, "original", "55", 3), state(oldSlug, "different", "90", 3)]);
    expect(read(original)).toBe("55");
    expect(read(differentDevice)).toBe("90");
    expect(read(legacy)).toBe("90");
    expect(feedback()).toBe("55");

    const updates = vi.fn();
    const unsubscribe = haStore.subscribe((store) => store.entities, updates);
    try {
      frame("batch", [state(oldSlug, "original", "unavailable", 4, true), state(oldSlug, null, "unavailable", 2, true)]);
      expect(updates).not.toHaveBeenCalled();
      expect(read(original)).toBe("55");
      expect(read(differentDevice)).toBe("90");
      expect(read(legacy)).toBe("90");
      expect(feedback()).toBe("55");

      frame("batch", [state(oldSlug, null, "unavailable", 5, true), state(newSlug, "original", "unavailable", 5, true)]);
      expect(updates).toHaveBeenCalledTimes(1);
      expect(read(legacy)).toBe("unavailable");
      expect(read(differentDevice)).toBe("90");
      expect(read(original)).toBe("unavailable");
      expect(feedback()).toBe("unavailable");
    } finally {
      unsubscribe();
    }

    frame("hello", [state(oldSlug, "different", "91", 6)]);
    expect(read(original)).toBeUndefined();
    expect(feedback()).toBeUndefined();
    expect(read(differentDevice)).toBe("91");
    expect(read(legacy)).toBe("91");
  } finally {
    handle.close();
  }
});
