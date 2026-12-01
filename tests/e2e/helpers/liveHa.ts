import type { Page } from "@playwright/test";

export interface SyntheticHaItem {
  topic: "ha.state";
  key: string;
  payload: {
    state: string;
    registryId?: string;
    attributes?: Record<string, unknown>;
    lastUpdated?: number;
  };
}

/** Install before navigation. Tests can then drive the browser's real SSE parser deterministically. */
export async function installSyntheticHa(page: Page): Promise<void> {
  await page.addInitScript(() => {
    // WebKit does not consistently apply serviceWorkers:"block". A synthetic network
    // fixture must prevent registration before the sign-in page can install the PWA.
    if ("serviceWorker" in navigator) Object.defineProperty(navigator.serviceWorker, "register", {
      value: () => Promise.reject(new Error("Service workers disabled for synthetic HA fixtures")),
    });
    const sources = new Set<EventTarget>();
    class SyntheticEventSource extends EventTarget {
      static readonly CLOSED = 2;
      readyState = 0;
      constructor(_url: string | URL, _init?: EventSourceInit) {
        super();
        void _url;
        void _init;
        sources.add(this);
      }
      close() {
        this.readyState = SyntheticEventSource.CLOSED;
        sources.delete(this);
      }
    }
    Object.defineProperty(window, "EventSource", { configurable: true, value: SyntheticEventSource });
    (window as unknown as { __vhSyntheticHa: { emit(type: string, data?: unknown): void } })
      .__vhSyntheticHa = {
        emit(type, data) {
          for (const source of sources) {
            const event = type === "open"
              ? new Event("open")
              : new MessageEvent(type, { data: JSON.stringify(data ?? {}) });
            source.dispatchEvent(event);
          }
        },
      };
  });
}

export async function openSyntheticHa(
  page: Page,
  { status = "subscribed", items = [] }: {
    status?: "subscribed" | "degraded" | "disconnected";
    items?: readonly SyntheticHaItem[];
  } = {},
): Promise<void> {
  await page.evaluate(({ status, items }) => {
    const source = (window as unknown as { __vhSyntheticHa: { emit(type: string, data?: unknown): void } }).__vhSyntheticHa;
    source.emit("open");
    source.emit("hello", { seq: 0, items: [...items, { topic: "integration.status", key: "ha", payload: { state: status } }] });
  }, { status, items });
}

export async function emitHaBatch(page: Page, items: readonly SyntheticHaItem[], seq = 1): Promise<void> {
  await page.evaluate(
    ({ items, seq }) => {
      (window as unknown as { __vhSyntheticHa: { emit(type: string, data: unknown): void } })
        .__vhSyntheticHa.emit("batch", { seq, items });
    },
    { items, seq },
  );
}
