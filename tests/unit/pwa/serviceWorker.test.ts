import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

type WorkerEvent = {
  waitUntil?: (promise: Promise<unknown>) => void;
  request?: Pick<Request, "method" | "mode" | "url">;
  respondWith?: (response: Promise<Response | undefined>) => void;
};

function workerHarness() {
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  const fetch = vi.fn<(request: Request) => Promise<Response>>();
  const cachedOffline = new Response("Connection required", { status: 200 });
  const cache = {
    addAll: vi.fn(),
    match: vi.fn(async (value: string | Request) =>
      value === "/offline.html" ? cachedOffline : undefined,
    ),
    delete: vi.fn(),
    keys: vi.fn(async (): Promise<Request[]> => []),
  };
  const caches = {
    open: vi.fn(async () => cache),
    keys: vi.fn(async (): Promise<string[]> => []),
    delete: vi.fn(),
  };
  const self = {
    location: { origin: "https://home.example" },
    addEventListener: (name: string, listener: (event: WorkerEvent) => void) =>
      listeners.set(name, listener),
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn() },
  };

  const source = readFileSync(new URL("../../../public/sw.js", import.meta.url), "utf8");
  vm.runInNewContext(source, { self, caches, fetch, URL, Response, Promise });

  return { fetch, listeners, caches, cache, self };
}

describe("PWA service worker privacy boundary", () => {
  it.each(["/today", "/api/events", "/api/house-model/house/status", "/_next/static/chunks/app.js", "/icons/icon-192-v2.png?v=100"])(
    "leaves %s to the browser",
    (pathname) => {
      const { listeners } = workerHarness();
      const respondWith = vi.fn();
      listeners.get("fetch")?.({
        request: new Request(`https://home.example${pathname}`),
        respondWith,
      });

      expect(respondWith).not.toHaveBeenCalled();
    },
  );

  it("falls back to the household-neutral offline document for a failed navigation", async () => {
    const { fetch, listeners } = workerHarness();
    fetch.mockRejectedValueOnce(new TypeError("offline"));
    let response: Promise<Response | undefined> | undefined;

    listeners.get("fetch")?.({
      request: {
        method: "GET",
        mode: "navigate",
        url: "https://home.example/today",
      },
      respondWith: (value) => {
        response = value;
      },
    });

    expect(await response).toHaveProperty("status", 200);
    expect(await (await response)?.text()).toBe("Connection required");
  });

  it("serves requested artwork from the network when browser cache storage is unavailable", async () => {
    const { fetch, listeners, caches } = workerHarness();
    caches.open.mockRejectedValue(new Error("Storage unavailable"));
    fetch.mockResolvedValueOnce(new Response("icon", { status: 200 }));
    let response: Promise<Response | undefined> | undefined;
    listeners.get("fetch")?.({
      request: new Request("https://home.example/icons/house.svg"),
      respondWith: value => { response = value; },
    });
    expect(await (await response)?.text()).toBe("icon");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("recovers space occupied by old releases and activates even when offline storage is full", async () => {
    const { listeners, caches, cache, self, fetch } = workerHarness();
    caches.keys.mockResolvedValue(["vh-public-shell-v0", "vh-public-shell-v1", "another-app-cache"]);
    const oldChunk = new Request("https://home.example/_next/static/chunks/previous-build.js");
    const existingOffline = new Request("https://home.example/offline.html");
    cache.keys.mockResolvedValue([oldChunk, existingOffline]);
    cache.addAll.mockRejectedValue(new Error("Storage full"));
    let activation: Promise<unknown> | undefined;
    listeners.get("activate")?.({ waitUntil: value => { activation = value; } });
    await activation;
    expect(caches.delete.mock.calls).toEqual([["vh-public-shell-v0"]]);
    expect(cache.delete.mock.calls).toEqual([[oldChunk]]);
    expect(self.clients.claim).toHaveBeenCalledOnce();
    caches.open.mockRejectedValue(new Error("Storage unavailable"));
    fetch.mockRejectedValue(new TypeError("Offline"));
    let response: Promise<Response | undefined> | undefined;
    listeners.get("fetch")?.({
      request: { method: "GET", mode: "navigate", url: "https://home.example/house" },
      respondWith: value => { response = value; },
    });
    expect((await response)?.status).toBe(503);
    expect(await (await response)?.text()).toContain("Connection required");
  });
});
