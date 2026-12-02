"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/ui";
import type { ScheduleExcerptSource } from "@/features/maintenance/ScheduleExcerpt";
import { SelectablePassage } from "./SelectablePassage";
import type { NameplatePick } from "./NameplateContext";

type Recognition = { status: "idle" } | { status: "reading"; slow?: boolean } | { status: "ready"; text: string } |
  { status: "error"; message: string };

function failureMessage(status: number, error: unknown) {
  if (status === 401 || status === 403 || (typeof error === "string" && error.includes("account_changed"))) {
    return "Sign back into the account that opened this file, then try again.";
  }
  if (status === 404) return "This file is unavailable. Reopen it from Documents.";
  if (status === 409) return "Text recognition is busy. Try again in a moment.";
  if (error === "recognition_text_limit") return "There’s too much text to read at once. Try a cropped image of the section you need.";
  if (error === "recognition_image_limit") return "This photo is too large to read. Try a smaller copy or crop the label you need.";
  if (status === 504 || error === "recognition_timeout") return "Reading took too long. Try again, or use a cropped image of the section you need.";
  if (status === 422) return "This image or page could not be read. Check the original file.";
  if (status === 429) return "Text recognition has reached its limit. Try again later.";
  if (status === 503) return "Text recognition is unavailable. Try again later.";
  return "Could not read the text. You can try again or read the original.";
}

/** Mounted for a single authorized account, file and page. The full reader unmounts when parked. */
export function useDocumentRecognition(fileId: string, page: number | null, accountId: string | undefined) {
  const [state, setState] = useState<Recognition>({ status: "idle" });
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!accountId) return;
    function abort() {
      request.current?.abort();
      request.current = null;
    }
    function onVisibilityChange() {
      if (document.visibilityState !== "hidden") return;
      const interrupted = Boolean(request.current);
      abort();
      setState(interrupted
        ? { status: "error", message: "Reading was interrupted. Try again when you’re ready." }
        : { status: "idle" });
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      abort();
    };
  }, [accountId]);
  async function read() {
    if (!accountId || request.current || document.visibilityState === "hidden") return;
    const controller = new AbortController();
    request.current = controller;
    setState({ status: "reading" });
    const slowRead = window.setTimeout(() => {
      if (request.current === controller && !controller.signal.aborted) setState({ status: "reading", slow: true });
    }, 4000);
    try {
      const response = await fetch(`/api/attachments/${encodeURIComponent(fileId)}/recognized-text`, {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        signal: controller.signal, body: JSON.stringify({ page, expectedAccountId: accountId }),
      });
      const result: unknown = await response.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (response.ok && result && typeof result === "object" && "text" in result && typeof result.text === "string") {
        setState({ status: "ready", text: result.text.trim() });
      } else {
        const error = result && typeof result === "object" && "error" in result ? result.error : null;
        setState({ status: "error", message: failureMessage(response.status, error) });
      }
    } catch {
      if (!controller.signal.aborted) setState({ status: "error", message: "Reading was interrupted. Check your connection and try again." });
    } finally {
      window.clearTimeout(slowRead);
      if (request.current === controller) request.current = null;
    }
  }
  return { state, read };
}

export function RecognitionControl({ state, read, page, nativeText, onAdd, nameplate, scheduleSource }: {
  state: Recognition; read: () => void; page: number | null; nativeText?: string; onAdd?: (text: string) => void;
  nameplate?: NameplatePick; scheduleSource?: ScheduleExcerptSource;
}) {
  const label = page === null ? "Read text from photo" : nativeText?.trim() ? "Read text from page image" : "Read text from this page";
  return <div className={state.status === "idle" || state.status === "reading" && !state.slow ? undefined : "w-full space-y-2"}>
    {state.status !== "ready" && <Button size="sm" loading={state.status === "reading"} onClick={read}>
      {state.status === "reading" ? "Reading text…" : label}
    </Button>}
    {state.status === "reading" && state.slow && <p role="status" className="text-sm text-ink-2">
      Reading on the home server. The first read can take longer. Keep this page open.
    </p>}
    {state.status === "error" && <p role="alert" className="text-sm text-overdue">{state.message}</p>}
    {state.status === "ready" && (state.text ? <>
      <p role="status" className="text-sm text-ink-2">Check the recognized text against the original.</p>
      <SelectablePassage label={page === null ? "Recognized text from photo" : `Recognized text from page ${page}`}
        text={state.text} onAdd={onAdd} nameplate={nameplate} scheduleSource={scheduleSource} canJoinLines />
    </> : <p role="status" className="text-sm text-ink-2">No text was recognized {page === null ? "in this photo" : "on this page"}.</p>)}
  </div>;
}
