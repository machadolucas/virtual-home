"use client";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { retryAlignmentAttempts } from "../alignmentAttemptApi";
import { FrameTiming } from "./FrameTiming";
import { downloadHouseImage } from "../capture";
import { Button } from "@/ui";
import { useHouseRuntime, useHouseStore } from "../hooks/useHouseStore";
import { probeModes, type ImmersiveMode } from "./presentation";
import { discardPendingRoomSurvey, getPendingRoomSurvey, retryPendingRoomSurvey, subscribePendingRoomSurvey } from "./pendingRoomSurvey";
import {
  discardPendingHeadsetCapture, getPendingHeadsetCapture, getPendingHeadsetImage,
  retryHeadsetCapture, subscribeHeadsetCapture,
} from "./headsetCapture";

export function EntryButtons() {
  const runtime = useHouseRuntime();
  const phase = useHouseStore(s => s.phase);
  const immersive = useHouseStore(s => s.immersiveMode);
  const [supported, setSupported] = useState({ vr: false, mr: false });
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [captureNotice, setCaptureNotice] = useState("");
  const [surveyNotice, setSurveyNotice] = useState("");
  const pendingCapture = useSyncExternalStore(
    useCallback(listener => subscribeHeadsetCapture(runtime, listener), [runtime]),
    useCallback(() => getPendingHeadsetCapture(runtime), [runtime]),
    () => null,
  );
  const pendingSurvey = useSyncExternalStore(
    useCallback(listener => subscribePendingRoomSurvey(runtime, listener), [runtime]),
    useCallback(() => getPendingRoomSurvey(runtime), [runtime]),
    () => null,
  );
  const retrySurvey = async () => {
    setSurveyNotice("");
    try {
      if (await retryPendingRoomSurvey(runtime)) setSurveyNotice("Room reference saved to Room surveys.");
    } catch { /* The failed request remains available to retry. */ }
  };
  const retryCapture = async () => {
    setCaptureNotice("");
    try {
      if (await retryHeadsetCapture(runtime)) setCaptureNotice("Headset capture saved to Model fixes.");
    } catch { /* The pending capture keeps its image and reports the failure inline. */ }
  };
  useEffect(() => {
    let live = true;
    const xr = navigator.xr;
    const check = () => { void probeModes(xr, window.isSecureContext).then(result => { if (live) setSupported(result); }); };
    check(); xr?.addEventListener("devicechange", check);
    return () => { live = false; xr?.removeEventListener("devicechange", check); };
  }, []);
  useEffect(() => {
    if (!runtime.userId) return;
    const userId = runtime.userId;
    let active = true;
    let replaying = false;
    let requested = false;
    const retry = async () => {
      requested = true;
      if (replaying) return;
      replaying = true;
      try {
        while (active && requested) {
          requested = false;
          await retryAlignmentAttempts(runtime.base, userId);
        }
      } finally { replaying = false; }
    };
    // Taking off the headset can suspend House without changing the Wi-Fi link.
    const onVisible = () => { if (document.visibilityState === "visible") retry(); };
    retry();
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [runtime.base, runtime.userId]);
  const enter = async (mode: ImmersiveMode) => {
    setError(""); setCaptureNotice(""); setSurveyNotice(""); setStarting(true);
    try {
      if (!runtime.enterImmersive) throw new Error("The 3D scene is still loading.");
      await runtime.enterImmersive(mode);
    } catch (err) { setError(err instanceof Error ? err.message : "The headset declined the session."); }
    finally { setStarting(false); }
  };
  const loading = starting || !["interactive", "enriching", "ready", "degraded"].includes(phase);
  if (!supported.vr && !supported.mr && !error && !pendingCapture && !captureNotice && !pendingSurvey && !surveyNotice) return null;
  return <div className="flex min-w-0 flex-wrap items-center gap-1" aria-label="Headset modes">{supported.vr && <Button size="sm" disabled={loading} onClick={() => void enter("vr")}>Enter VR</Button>}
    {supported.mr && <Button size="sm" disabled={loading} onClick={() => void enter("mr")}>Enter mixed reality</Button>}
    {supported.mr && <Button size="sm" disabled={loading} onClick={() => void enter("survey")}>Survey room</Button>}
    {(supported.vr || supported.mr) && <details className="text-xs text-muted"><summary className="cursor-pointer px-1">Quest controls</summary>
      {supported.vr && <p className="max-w-64 p-1">Point the left controller at the ground. Click its trigger to teleport, or hold the trigger and steer the landing arrow with the left stick. Release to land. The left stick walks and the right stick turns. Choose smooth or snap turning under Movement and comfort. Squeeze a grip for the menu. Press B to go back a menu or undo a teleport. With hands, hold a floor pinch to aim, or point and pinch the wrist menu.</p>}
      {supported.mr && <p className="max-w-64 p-1"><strong>Walking in mixed reality.</strong> Quest controls the play boundary. Use Quick controls → Boundary → Roomscale to draw a clear play area on one level. For another play area, open mixed reality there and let House recheck alignment.</p>}
    </details>}
    {(supported.vr || supported.mr) && <FrameTiming userId={runtime.userId} />}
    {(pendingCapture || captureNotice) && <p role="status" className="text-xs text-ink-2">{pendingCapture?.message ?? captureNotice}</p>}
    {pendingCapture?.status === "retry" && <>
      <Button size="sm" onClick={() => void retryCapture()}>Retry headset capture</Button>
      <details className="text-xs"><summary className="cursor-pointer px-1">Capture options</summary>
        <div className="flex flex-wrap gap-1 py-1">
          <Button size="sm" onClick={() => {
            const image = getPendingHeadsetImage(runtime);
            if (image) downloadHouseImage(image, "headset-view");
          }}>Download captured image</Button>
          <Button size="sm" variant="ghost" onClick={() => {
            if (window.confirm("Discard this unsaved headset capture?")) {
              discardPendingHeadsetCapture(runtime);
              setCaptureNotice("");
            }
          }}>Discard capture</Button>
        </div>
      </details>
    </>}
    {!immersive && (pendingSurvey || surveyNotice) && <p role="status" className="text-xs text-ink-2">
      {pendingSurvey?.status === "retry" ? `Room reference not confirmed. ${pendingSurvey.message}` : pendingSurvey?.message ?? surveyNotice}
    </p>}
    {!immersive && pendingSurvey?.status === "retry" && <>
      <Button size="sm" onClick={() => void retrySurvey()}>Retry room reference</Button>
      <Button size="sm" variant="ghost" onClick={() => {
        if (window.confirm("Discard the pending room reference? Any copy already saved on the server will remain in Room surveys.")) {
          discardPendingRoomSurvey(runtime);
          setSurveyNotice("");
        }
      }}>Discard pending reference</Button>
    </>}
    {error && <p role="alert" className="text-xs text-overdue">{error}</p>}</div>;
}
