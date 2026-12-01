"use client";

import { useEffect, useState, type ReactNode } from "react";
import { SIGN_OUT_NOTICE_KEY } from "@/server/auth/client";

const CHECK_INTERVAL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** Withdraw the rendered session when the server confirms the browser has left it. */
export function SessionBoundary({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const [transition, setTransition] = useState<"signed-out" | "changed" | null>(null);

  useEffect(() => {
    if (transition === "changed") {
      // The old record provider and editor guard have unmounted. Keep the route with the new account.
      window.location.reload();
      return;
    }
    if (transition === "signed-out") {
      const { pathname, search, hash } = window.location;
      window.location.replace(`/login?${new URLSearchParams({ next: pathname + search + hash })}`);
      return;
    }

    let timer: ReturnType<typeof setInterval> | undefined;
    let request: AbortController | undefined;
    let checkAgain = false;
    let leaving = false;

    const check = () => {
      if (document.visibilityState === "hidden" || request || leaving) return;
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      void (async () => {
        try {
          const response = await fetch("/api/session/identity", { cache: "no-store", signal: controller.signal });
          const nextSession = response.ok
            ? (await response.json() as { sessionId?: unknown }).sessionId
            : null;
          if (controller.signal.aborted) return;
          if (response.status === 401 || (typeof nextSession === "string" && nextSession !== sessionId)) {
            leaving = true;
            setTransition(response.status === 401 ? "signed-out" : "changed");
          }
        } catch {
          // A broken connection says nothing about the session. Retry when visible and online.
        } finally {
          clearTimeout(timeout);
          if (request === controller) {
            request = undefined;
            if (checkAgain) {
              checkAgain = false;
              check();
            }
          }
        }
      })();
    };

    const stop = () => {
      clearInterval(timer);
      timer = undefined;
      request?.abort();
      request = undefined;
      checkAgain = false;
    };
    const syncVisibility = () => {
      if (document.visibilityState === "hidden") { stop(); return; }
      timer ??= setInterval(check, CHECK_INTERVAL_MS);
      check();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SIGN_OUT_NOTICE_KEY || event.newValue === null) return;
      if (request) checkAgain = true;
      else check();
    };

    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", syncVisibility);
    window.addEventListener("pagehide", stop);
    window.addEventListener("online", syncVisibility);
    window.addEventListener("storage", onStorage);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", syncVisibility);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", syncVisibility);
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("online", syncVisibility);
      window.removeEventListener("storage", onStorage);
    };
  }, [sessionId, transition]);

  return transition ? <p role="status" className="p-4">Updating sign-in…</p> : children;
}
