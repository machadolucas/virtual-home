"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, ClipboardList, Upload } from "lucide-react";
import { Button, Dialog } from "@/ui";
import { useHouseRuntime, useHouseStore } from "../hooks/useHouseStore";
import {
  captureDesktopModelFix,
  editModelFix,
  getModelFix,
  listModelFixes,
  MODEL_FIX_SAVED_EVENT,
  ModelFixRequestError,
  modelFixImageUrl,
  prepareQuestFixScreenshot,
  reopenModelFixView,
  saveModelFix,
  uploadQuestFixScreenshot,
} from "../modelFixApi";
import {
  MAX_MODEL_FIX_DESCRIPTION, MAX_MODEL_FIX_SCREENSHOTS,
  modelFixFingerprint,
  type ModelFix, type ModelFixCapture, type ModelFixResolution, type ModelFixStatus, type ModelFixSummary,
  type ModelFixViewScreenshot,
} from "../modelFixTypes";
import { requestModelFixNavigation } from "./modelFixNavigation";
import { useFurnishings } from "./furnishings/FurnishingsProvider";
import { OPEN_ROOM_SURVEY } from "../roomSurveyApi";
import type { HouseRuntime } from "../runtime";
import type { RoutePointPlace } from "../model/types";
import { capturedVent, currentFittingPoint, currentFittingRoute, sameMeasuredVent } from "../modelFixVent";

// The View popover unmounts. Retain unsaved notes only for the lifetime of this
// signed-in house workspace, including when moving between two fixes.
const descriptionDrafts = new WeakMap<HouseRuntime, Map<string, { original: string; text: string }>>();

type PendingAttachment = { requestId: string; image: Blob; name: string };
const questAttachments = new WeakMap<HouseRuntime, Map<string, PendingAttachment>>();

const source = { desktop: "Desktop", vr: "Virtual reality", mr: "Mixed reality overlay only" } as const;

function fixContext(item: ModelFixSummary, fingerprint: string | null) {
  const subject = item.subject;
  if (!subject) return null;
  const type = { fitting: "Vent fitting", unlistedVent: "Unlisted vent", measurement: "Route measurement",
    route: "Route", room: "Room", equipment: "Equipment" }[subject.kind];
  const label = subject.routeName ?? subject.equipmentName;
  return [fingerprint && subject.fingerprint !== fingerprint && "Earlier model", type, subject.roomName, label].filter(Boolean).join(" · ");
}

function distanceCm(a: [number, number, number], b: [number, number, number]) {
  return (100 * Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])).toFixed(1);
}

function placeText(runtime: HouseRuntime, place: RoutePointPlace): string {
  const model = runtime.manifest;
  const room = place.roomId && (model?.rooms.get(place.roomId)?.name ?? place.roomId);
  const floor = place.floorId && (model?.floors.get(place.floorId)?.name ?? place.floorId);
  return [room, floor].filter(Boolean).join(", ");
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Could not complete the model fix request.";
}

export function HouseFixes({ onFollowRoute, onNavigationPendingChange }: {
  onFollowRoute: () => void;
  onNavigationPendingChange: (pending: boolean) => void;
}) {
  const runtime = useHouseRuntime();
  const furnishings = useFurnishings();
  const ready = useHouseStore((s) => ["interactive", "enriching", "ready", "degraded"].includes(s.phase));
  const fingerprint = useHouseStore((s) => s.fingerprint);
  const routes = useHouseStore((s) => s.routes);
  const editorSaving = useHouseStore((s) => s.editorSaving);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ModelFixStatus>("pending");
  const [list, setList] = useState<{ items: ModelFixSummary[]; nextCursor: string | null } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [fix, setFix] = useState<ModelFix | null>(null);
  const [description, setDescription] = useState("");
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [resolutionKind, setResolutionKind] = useState<ModelFixResolution["kind"]>("model_revision");
  const [resolutionText, setResolutionText] = useState("");
  const [busy, setBusy] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const captureInFlight = useRef(false);
  const filePicker = useRef<HTMLInputElement>(null);
  const retry = useRef<{ requestId: string; capture: ModelFixCapture; fixId?: string } | null>(null);
  const [retryTarget, setRetryTarget] = useState<string | null | undefined>(undefined);
  const { base } = runtime;
  const pendingQuest = fix && questAttachments.get(runtime)?.get(fix.id);

  const changeDescription = (text: string, reviewed = false) => {
    if (!fix) return;
    let drafts = descriptionDrafts.get(runtime);
    if (!drafts) { drafts = new Map(); descriptionDrafts.set(runtime, drafts); }
    const original = reviewed ? fix.description : drafts.get(fix.id)?.original ?? fix.description;
    if (text === fix.description) drafts.delete(fix.id);
    else drafts.set(fix.id, { original, text });
    setChangedElsewhere(text !== fix.description && original !== fix.description);
    if (reviewed) setNotice(null);
    setDescription(text);
  };

  const showRecord = (record: ModelFix) => {
    const drafts = descriptionDrafts.get(runtime);
    const draft = drafts?.get(record.id);
    if (draft?.text === record.description) drafts?.delete(record.id);
    if (record.status === "resolved") setResolving(false);
    setFix(record);
    setDescription(draft?.text ?? record.description);
    setChangedElsewhere(!!draft && draft.original !== record.description && draft.text !== record.description);
  };

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void listModelFixes(base, status, undefined, controller.signal).then((page) => {
      if (!controller.signal.aborted) setList(page);
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(errorText(err));
    });
    return () => controller.abort();
  }, [base, open, refresh, status]);

  useEffect(() => {
    function saved(event: Event) {
      const detail = (event as CustomEvent<{ base: string }>).detail;
      if (detail?.base === base) setRefresh((value) => value + 1);
    }
    window.addEventListener(MODEL_FIX_SAVED_EVENT, saved);
    return () => window.removeEventListener(MODEL_FIX_SAVED_EVENT, saved);
  }, [base]);

  const navigating = useRef(false);
  const retryFocus = useRef<string | null>(null);
  const navigationControls = useRef(new Map<string, HTMLButtonElement>());
  const navigationMessageRef = useRef<HTMLParagraphElement>(null);
  const [navigationMessage, setNavigationMessage] = useState<{ text: string; error: boolean } | null>(null);

  const restoreNavigationFocus = useCallback((event?: Event) => {
    const control = retryFocus.current;
    if (!control) return;
    const button = navigationControls.current.get(control);
    const target = button && !button.disabled ? button : navigationMessageRef.current;
    target?.focus();
    if (target && document.activeElement === target) {
      event?.preventDefault();
      retryFocus.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open || !navigationMessage || !retryFocus.current) return;
    // A quick cancellation can reopen the same Radix focus scope during its closing animation.
    const frame = requestAnimationFrame(() => restoreNavigationFocus());
    return () => cancelAnimationFrame(frame);
  }, [open, navigationMessage, restoreNavigationFocus]);

  const close = () => {
    setOpen(false);
    setError(null);
    setNavigationMessage(null);
  };

  const capture = async (fixId?: string, resend = false) => {
    if (captureInFlight.current) return;
    captureInFlight.current = true;
    setCapturing(true);
    setError(null);
    setNotice(null);
    let pending = resend ? retry.current : null;
    try {
      pending ??= { requestId: crypto.randomUUID(), capture: await captureDesktopModelFix(runtime), fixId };
      const stored = await saveModelFix(base, pending.capture, pending.requestId, pending.fixId, runtime.userId);
      if (fixId) showRecord(stored);
      const message = fixId ? "Screenshot added." : "Model fix captured.";
      setNotice(message);
      runtime.store.getState().announce(message);
      retry.current = null;
      setRetryTarget(undefined);
    } catch (err) {
      setError(errorText(err));
      retry.current = pending;
      setRetryTarget(pending ? pending.fixId ?? null : undefined);
    } finally {
      captureInFlight.current = false;
      setCapturing(false);
    }
  };

  const viewFix = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const record = await getModelFix(base, id);
      showRecord(record);
      setResolving(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const save = async (nextStatus?: ModelFixStatus, resolution?: ModelFixResolution) => {
    if (!fix || busy || capturing || changedElsewhere) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const record = await editModelFix(base, fix.id, {
        expectedUpdatedAtMs: fix.updatedAtMs,
        description,
        status: nextStatus,
        resolution,
      }, runtime.userId);
      descriptionDrafts.get(runtime)?.delete(record.id);
      showRecord(record);
      setResolving(false);
      setRefresh((value) => value + 1);
      setNotice("Model fix saved.");
    } catch (err) {
      if (err instanceof ModelFixRequestError && err.code === "model_fix_changed") {
        try {
          showRecord(await getModelFix(base, fix.id));
          setNotice("Loaded the latest version. Review the fix before saving again.");
        } catch (reloadError) { setError(errorText(reloadError)); }
      } else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const attachQuest = async (file?: File) => {
    if (!fix || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      let attachments = questAttachments.get(runtime);
      if (!attachments) { attachments = new Map(); questAttachments.set(runtime, attachments); }
      let pending = attachments.get(fix.id);
      if (!pending) {
        if (!file) return;
        pending = { image: await prepareQuestFixScreenshot(file), name: file.name, requestId: crypto.randomUUID() };
        attachments.set(fix.id, pending);
      }
      const record = await uploadQuestFixScreenshot(base, fix.id, pending.image, pending.requestId, runtime.userId);
      attachments.delete(fix.id);
      showRecord(record);
      setNotice("Quest system screenshot attached.");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const loadMore = async () => {
    if (!list?.nextCursor) return;
    setBusy(true);
    setError(null);
    try {
      const page = await listModelFixes(base, status, list.nextCursor);
      setList({ items: [...list.items, ...page.items], nextCursor: page.nextCursor });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const navigate = async (control: string, openTarget: () => void | Promise<void>, onOpened: () => void) => {
    if (navigating.current) return;
    navigating.current = true;
    onNavigationPendingChange(true);
    setNavigationMessage(null);
    // Let the shared edit confirmation own focus while preserving the selected fix and its drafts.
    setOpen(false);
    try {
      const result = await requestModelFixNavigation(runtime, openTarget);
      if (result.kind === "opened") {
        onOpened();
        return;
      }
      retryFocus.current = control;
      setNavigationMessage(result.kind === "failed"
        ? { text: errorText(result.error), error: true }
        : { text: "The view stayed here. Try again or close this review to return to the editor.", error: false });
      setOpen(true);
    } finally {
      navigating.current = false;
      onNavigationPendingChange(false);
    }
  };

  const reopen = (screenshot: ModelFixViewScreenshot, control: string) => navigate(
    control,
    () => reopenModelFixView(runtime, screenshot),
    () => runtime.store.getState().announce("Saved viewpoint opened."),
  );

  const inspectCurrentDuct = (routeId: string, control: string) => navigate(control, () => {
    const state = runtime.store.getState();
    const route = currentFittingRoute(state.routes, routeId);
    if (!route) throw new Error("The recorded route is no longer available to inspect. This fix is still open.");
    runtime.store.setState({
      layers: { ...state.layers, routes: true },
      visibleRouteKinds: { ...state.visibleRouteKinds, [route.kind]: true },
      visibleSystems: { ...state.visibleSystems, [route.system]: true },
      renovationDate: null,
    });
    furnishings.select(null);
    runtime.select({ kind: "route", id: route.id }, { frame: true });
  }, onFollowRoute);

  const rememberControl = (key: string, button: HTMLButtonElement | null) => {
    if (button) navigationControls.current.set(key, button);
    else navigationControls.current.delete(key);
  };

  const screenshots = fix?.screenshots;
  const fittingReviews = useMemo(() => {
    if (!open || !screenshots) return [];
    return screenshots.map((screenshot) => {
      const sight = screenshot.viewpoint?.fittingObservation;
      if (!sight) return null;
      const original = screenshots.find((entry) => {
        const mark = capturedVent(entry.viewpoint);
        return mark && sameMeasuredVent(mark, sight);
      });
      const latest = screenshots.findLast((entry) => {
        const mark = entry.viewpoint?.fittingObservation;
        return mark && sameMeasuredVent(mark, sight);
      });
      const currentRoute = latest?.id === screenshot.id ? currentFittingRoute(routes, sight.routeId) : undefined;
      const comparable = screenshot.fingerprint === fingerprint && original?.fingerprint === fingerprint;
      const currentPoint = currentRoute ? currentFittingPoint(currentRoute, sight, comparable) : undefined;
      return { original, latest, currentRoute, comparable, currentPoint };
    });
  }, [open, screenshots, routes, fingerprint]);

  const resolutionInput = resolutionText.trim();
  const combined = [fix?.description, description.trim()].filter(Boolean).join("\n\n");
  const overLimit = combined.length - MAX_MODEL_FIX_DESCRIPTION;
  const saveBlocked = busy || capturing || changedElsewhere;
  const resolutionValid = resolutionKind === "model_revision" ? modelFixFingerprint.safeParse(resolutionInput).success : resolutionInput.length > 0;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <Button size="sm" variant="ghost" icon={<Camera className="size-4" />} loading={capturing && !open}
        disabled={!ready || capturing} onClick={() => void capture()}>
        Capture model fix
      </Button>
      <Dialog open={open} onOpenChange={(value) => {
        if (busy || capturing || navigating.current) return;
        if (value) {
          setError(null);
          setNotice(null);
          setOpen(true);
        } else close();
      }} onOpenAutoFocus={restoreNavigationFocus} trigger={<Button size="sm" variant="ghost" icon={<ClipboardList className="size-4" />}>Model fixes</Button>}
        title={fix ? "Model fix" : "Model fixes"} size="lg"
        description={fix ? "Review its screenshots, describe the change, and update its status." : "Review captures for this house model."}>
        {error && <p role="alert" className="mb-3 text-overdue">{error}</p>}
        {notice && <p role="status" className="mb-3">{notice}</p>}
        {navigationMessage && <p ref={navigationMessageRef} tabIndex={-1}
          role={navigationMessage.error ? "alert" : "status"}
          className={navigationMessage.error ? "mb-3 text-overdue" : "mb-3"}>{navigationMessage.text}</p>}
        {fix ? (
          <div className="grid gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="ghost" disabled={busy || capturing} onClick={() => { setFix(null); setError(null); setNavigationMessage(null); }}>All fixes</Button>
              <span className="text-ink-3">{fix.status === "pending" ? "Pending" : "Resolved"}</span>
            </div>
            {fix.surveyObservation && <div className="flex flex-wrap items-center gap-2 rounded-md bg-surface-2 px-3 py-2">
              <span>{fix.surveyObservation.kind === "discrepancy" ? "Scan discrepancy with comparison outlines"
                : fix.surveyObservation.kind === "structure" ? "Structural survey observation" : "New object survey observation"}</span>
              <Button size="sm" onClick={() => {
                close();
                window.dispatchEvent(new CustomEvent(OPEN_ROOM_SURVEY, { detail: { id: fix.surveyObservation?.surveyId } }));
              }}>Open room survey</Button>
            </div>}
            <label className="grid gap-1 font-medium text-ink">
              Description
              <textarea className="min-h-24 rounded-md border border-line bg-surface px-3 py-2 font-normal text-ink"
                maxLength={MAX_MODEL_FIX_DESCRIPTION} value={description} onChange={(event) => changeDescription(event.target.value)} disabled={busy}
                placeholder="What needs to change in the model?" />
            </label>
            {changedElsewhere && <section aria-label="Description saved elsewhere" className="grid gap-2 rounded-md border border-line bg-surface-2 p-3">
              <p className="font-medium">Description saved elsewhere</p>
              <p className="whitespace-pre-wrap break-words text-sm">{fix.description || "No description"}</p>
              <p className="text-sm">Choose which text to keep before saving or changing the status.</p>
              <div className="flex flex-wrap gap-2">
                {fix.description && description.trim() && <Button size="sm" variant="primary" disabled={busy || overLimit > 0}
                  onClick={() => changeDescription(combined, true)}>Keep both</Button>}
                <Button size="sm" disabled={busy} onClick={() => changeDescription(fix.description, true)}>Use saved description</Button>
                <Button size="sm" disabled={busy} onClick={() => changeDescription(description, true)}>Use my draft</Button>
              </div>
              {overLimit > 0 && <p className="text-sm">Shorten the combined text by {overLimit} characters to keep both.</p>}
            </section>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" disabled={saveBlocked || description.trim() === fix.description} onClick={() => void save()}>Save description</Button>
              {fix.status === "pending" ? (
                <Button size="sm" aria-expanded={resolving} disabled={saveBlocked} onClick={() => {
                  setResolutionKind("model_revision");
                  setResolutionText(fingerprint ?? "");
                  setResolving((value) => !value);
                }}>Resolve fix</Button>
              ) : <Button size="sm" disabled={saveBlocked} onClick={() => void save("pending")}>Mark pending</Button>}
              <Button size="sm" loading={capturing} disabled={!ready || busy || capturing || fix.screenshots.length >= MAX_MODEL_FIX_SCREENSHOTS}
                icon={<Camera className="size-4" />} onClick={() => void capture(fix.id, retryTarget === fix.id)}>
                {retryTarget === fix.id ? "Retry screenshot" : "Add current screenshot"}
              </Button>
              <input ref={filePicker} type="file" className="hidden" accept="image/png,image/jpeg,image/webp"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void attachQuest(file);
                }} />
              {pendingQuest ? <>
                <span className="break-all text-xs text-ink-2">{pendingQuest.name}</span>
                <Button size="sm" disabled={busy || capturing} onClick={() => void attachQuest()}>Retry Quest screenshot</Button>
                <Button size="sm" variant="ghost" disabled={busy || capturing} onClick={() => {
                  questAttachments.get(runtime)?.delete(fix.id);
                  setError(null);
                  setNotice("Screenshot retry cleared.");
                }}>Clear retry</Button>
              </> : <Button size="sm" disabled={busy || capturing || fix.screenshots.length >= MAX_MODEL_FIX_SCREENSHOTS}
                icon={<Upload className="size-4" />} onClick={() => filePicker.current?.click()}>
                Attach Quest system screenshot
              </Button>}
            </div>
            {resolving && <div className="grid gap-3 rounded-lg border border-line p-3">
              <label className="grid gap-1 font-medium text-ink">
                Resolution reference
                <select value={resolutionKind} onChange={(event) => {
                  const next = event.target.value === "route_change" ? "route_change" : "model_revision";
                  setResolutionKind(next);
                  setResolutionText(next === "model_revision" ? fingerprint ?? "" : "");
                }} className="rounded-md border border-line bg-surface px-2 py-1 font-normal">
                  <option value="model_revision">Model revision fingerprint</option>
                  <option value="route_change">Route change or route ID</option>
                </select>
              </label>
              <label className="grid gap-1 font-medium text-ink">
                {resolutionKind === "model_revision" ? "Fingerprint" : "Route change or route ID"}
                <input value={resolutionText} maxLength={resolutionKind === "model_revision" ? 64 : 1000}
                  onChange={(event) => setResolutionText(event.target.value)}
                  className="rounded-md border border-line bg-surface px-2 py-1 font-normal" />
              </label>
              <Button size="sm" variant="primary" className="w-fit" disabled={saveBlocked || !resolutionValid}
                onClick={() => void save("resolved", resolutionKind === "model_revision"
                  ? { kind: resolutionKind, fingerprint: resolutionInput }
                  : { kind: resolutionKind, note: resolutionInput })}>Mark resolved</Button>
            </div>}
            {fix.resolution && <div className="rounded-md bg-surface-2 px-3 py-2">
              <p className="font-medium text-ink">{fix.resolution.kind === "model_revision" ? "Resolved in model revision" : "Route change reference"}</p>
              <p className="break-all">{fix.resolution.kind === "model_revision" ? fix.resolution.fingerprint : fix.resolution.note}</p>
            </div>}
            {fix.screenshots.map((screenshot, index) => {
              const viewer = screenshot.content === "quest_system_screenshot" ? null : screenshot;
              const sameRevision = viewer?.fingerprint === fingerprint;
              const title = screenshot.content === "quest_camera_still" ? "Quest camera still" : viewer ? source[viewer.viewpoint.mode] : "Quest system screenshot";
              const overlay = viewer?.viewpoint.overlay;
              const mark = viewer?.viewpoint.routeMeasurement;
              const sight = viewer?.viewpoint.fittingObservation;
              const { original, latest, currentRoute: fittingRoute, comparable, currentPoint } = fittingReviews[index] ?? {};
              const currentRoute = mark && !sight ? currentFittingRoute(routes, mark.routeId) : fittingRoute;
              const reassignedPlace = currentPoint?.reassignedPlace;
              const reopenControl = `view:${screenshot.id}`;
              const routeControl = `route:${screenshot.id}`;
              return (
                <section key={screenshot.id} className="rounded-lg border border-line p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="font-medium text-ink">{title}</h3>
                      {overlay && <p className="text-xs text-ink-3">{overlay === "both" ? "Pipes and ducts" : overlay === "pipes" ? "Pipes" : "Ducts"}</p>}
                      <time className="text-xs text-ink-3" dateTime={new Date(screenshot.capturedAtMs).toISOString()}>{new Date(screenshot.capturedAtMs).toLocaleString()}</time>
                    </div>
                    {viewer && <Button ref={(node) => rememberControl(reopenControl, node)} size="sm"
                      disabled={!sameRevision || !ready || !runtime.controls || busy || capturing}
                      onClick={() => void reopen(viewer, reopenControl)}>
                      Open saved view
                    </Button>}
                    {currentRoute && <Button ref={(node) => rememberControl(routeControl, node)} size="sm"
                      disabled={busy || capturing || editorSaving}
                      onClick={() => void inspectCurrentDuct(currentRoute.id, routeControl)}>
                      {currentRoute.kind === "duct" ? "Inspect current duct" : "Inspect current route"}
                    </Button>}
                  </div>
                  {viewer && !sameRevision && <p className="mb-2 text-xs text-ink-3">Captured on an earlier model revision.</p>}
                  {viewer?.viewpoint.unlistedVent && <p className="mb-3 rounded-md bg-surface-2 p-3 text-sm">
                    Unlisted vent · measured centre {viewer.viewpoint.unlistedVent.position.map(v => v.toFixed(3)).join(", ")} m
                  </p>}
                  {viewer?.viewpoint.grilleCentre && <p className="mb-2 text-xs text-ink-3">Confirmed grille centre in photo · {viewer.viewpoint.grilleCentre.map(v => Math.round(v * 100) + "%").join(", ")} from top left</p>}
                  {sight && <div className="mb-3 rounded-md bg-surface-2 p-3 text-sm">
                    <p className="font-medium text-ink">{original?.id === screenshot.id ? "Original offset" : "Offset at rebinding"} · {distanceCm(sight.position, sight.modeledPosition)} cm</p>
                    <p>Observed {sight.position.map(v => v.toFixed(3)).join(", ")} m · Modeled at capture {sight.modeledPosition.map(v => v.toFixed(3)).join(", ")} m</p>
                    {reassignedPlace && <p className="text-sm">Measured in {placeText(runtime, sight)}. The recorded point is now assigned to {placeText(runtime, reassignedPlace)}.</p>}
                    {currentPoint && <p className="font-medium">
                      {reassignedPlace ? "Recorded point’s current position" : "Current modeled point"} · {distanceCm(sight.position, currentPoint.position)} cm from the measured centre
                    </p>}
                    {currentRoute && !currentPoint && <p className="text-xs text-ink-3">{comparable ? "Current fitting identity needs verification." : "Repeat the measurement to compare with this model revision."}</p>}
                    {latest?.id === screenshot.id && !currentRoute && <p className="text-xs text-ink-3">The recorded route is unavailable in the current model.</p>}
                    <p className="text-xs text-ink-3">{sight.method === "two_aims" ? "Two controller sights" : "Mapped room surface"}{sight.roomScan && ` · Room outline median ${(100 * sight.roomScan.medianM).toFixed(1)} cm`}{sight.check
                      ? ` · Independent corner difference ${distanceCm(sight.check.position, sight.check.modeledPosition)} cm`
                      : " · No independent corner check"}</p>
                  </div>}
                  {mark && !sight && <div className="mb-3 rounded-md bg-surface-2 p-3 text-sm">
                    <p className="font-medium text-ink">Measured route position</p>
                    {!currentRoute && <p className="text-xs text-ink-3">The recorded route is unavailable in the current model.</p>}
                    <p>{mark.position.map((v, i) => `${["X", "Y", "Z"][i]} ${v.toFixed(3)} m`).join(" · ")}</p>
                    <p className="text-xs text-ink-3">{mark.method === "two_aims" ? "Two controller aims" : "Tracked surface"} · Room alignment check {(mark.registrationErrorM * 100).toFixed(1)} cm</p>
                  </div>}
                  <div className={screenshot.imageCount === 2 ? "grid grid-cols-2 gap-2" : ""}>
                    {Array.from({ length: screenshot.imageCount }, (_, i) => {
                      const url = modelFixImageUrl(base, fix.id, screenshot, i);
                      const alt = `${viewer && screenshot.content !== "quest_camera_still" ? `${title} screenshot` : title}${screenshot.imageCount === 2 ? (i === 0 ? ", left eye" : ", right eye") : ""}`;
                      return <a key={url} href={url} target="_blank" rel="noreferrer" aria-label={`Open ${alt}`}>
                        {/* eslint-disable-next-line @next/next/no-img-element -- authenticated same-origin image bytes */}
                        <img src={url} alt={alt} loading="lazy" className="w-full max-h-80 rounded object-contain bg-surface-3" />
                      </a>;
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        ) : (
          <div className="grid gap-3">
            <div className="flex gap-2" aria-label="Fix status">
              {(["pending", "resolved"] as const).map((filter) => (
                <Button key={filter} size="sm" variant={status === filter ? "primary" : "secondary"} aria-pressed={status === filter}
                  disabled={busy || status === filter} onClick={() => { setStatus(filter); setList(null); }}>
                  {filter === "pending" ? "Pending" : "Resolved"}
                </Button>
              ))}
            </div>
            {list === null ? <p role="status">Loading…</p>
              : list.items.length === 0 ? <p>No {status} model fixes.</p>
                : <ul className="grid gap-2">{list.items.map((item) => (
                  <li key={item.id}>
                    <button type="button" disabled={busy} onClick={() => void viewFix(item.id)}
                      className="grid w-full gap-1 rounded-md border border-line bg-surface px-3 py-2 text-left hover:bg-surface-3">
                      {item.subject && <span className="line-clamp-2 text-xs font-medium text-accent-text [overflow-wrap:anywhere]">{fixContext(item, fingerprint)}</span>}
                      <span className="line-clamp-2 font-medium text-ink [overflow-wrap:anywhere]">{item.description || "Description needed"}</span>
                      <span className="text-xs text-ink-3">{source[item.mode]} · {new Date(item.createdAtMs).toLocaleString()}</span>
                    </button>
                  </li>
                ))}</ul>}
            {list?.nextCursor && <Button size="sm" disabled={busy} onClick={() => void loadMore()}>Load more</Button>}
          </div>
        )}
      </Dialog>
      {!open && error && <p role="alert" className="max-w-56 text-xs text-overdue">{error}</p>}
      {!open && retryTarget === null && <Button size="sm" variant="ghost" disabled={capturing} onClick={() => void capture(undefined, true)}>Retry capture</Button>}
      {!open && notice && <p role="status" className="text-xs text-ink-2">{notice}</p>}
    </div>
  );
}
