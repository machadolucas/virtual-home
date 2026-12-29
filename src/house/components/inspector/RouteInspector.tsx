"use client";
import { requestEditSwitch } from "../edit/confirmSwitch";
import { useRef, useState } from "react";
import Link from "next/link";
import { Archive, Network, PencilLine, SquarePen, Trash2, X } from "lucide-react";
import { polylineLength } from "@/house/model/geometry2d";
import { DUCT_FITTING_LABELS } from "@/domain/ductFitting";
import { AIR_STREAM_STYLE, classifyAirStream } from "@/domain/airStream";
import { MEDIUM_LABELS } from "@/features/projects/infraMedium";
import { canShowRouteInView, routeVisibilityBlockers } from "@/house/model/routeVisibility";
import { ROUTE_KIND_LABEL, ROUTE_SYSTEM_LABEL } from "@/house/model/propertyTree";
import { runVisibilityReason } from "@/features/projects/renovationDate";
import { Button } from "@/ui";
import { NotPersistedError } from "@/house/store/dataApi";
import type { RouteDto } from "@/features/projects/wire";
import type { Route, RouteId } from "@/house/model/types";
import { CERTAINTY_LEGEND, RouteFields } from "../routeEditor/RouteFields";
import { useHouseRuntime, useHouseStore, useShallow } from "../../hooks/useHouseStore";
import { Row } from "./RoomInspector";
import { RoutePathSummary } from "./RoutePathSummary";

/**
 * A route's identity, its confidence and its lifecycle — with the confidence stated in words as
 * well as in the line style, because a drawn line is not proof of a concealed installation.
 *
 * Editing lives in `RouteFields` (the same component the 2D path editors sit beside), so the
 * non-3D route to every capability is the same whether the canvas is up or has crashed.
 *
 * Deleting is **soft** by default: the run becomes `removed` with a removal date, which is what
 * makes "why is there a capped stub behind this panel?" answerable years later. The hard delete is
 * for a line that was drawn wrongly, and the confirmation says which is which.
 */
export function RouteInspector({ routeId }: { routeId: RouteId }) {
  const runtime = useHouseRuntime();
  const view = useHouseStore(
    useShallow((s) => ({
      routes: s.routes,
      index: s.index,
      labels: s.labelPreferences,
      modelId: s.modelId,
      renovationDate: s.renovationDate,
      layers: s.layers,
      routeDraft: s.routeDraft,
      activeRoutesOnly: s.activeRoutesOnly,
      visibleSystems: s.visibleSystems,
      visibleRouteKinds: s.visibleRouteKinds,
    })),
  );
  const { routes, index, modelId } = view;
  const beginRouteDraft = useHouseStore((s) => s.beginRouteDraft);
  const removeRoute = useHouseStore((s) => s.removeRoute);
  const upsertRoute = useHouseStore((s) => s.upsertRoute);
  const setDataError = useHouseStore((s) => s.setDataError);
  const showRouteInView = useHouseStore((s) => s.showRouteInView);
  const visibilityStatus = useRef<HTMLParagraphElement>(null);

  const [editing, setEditing] = useState(false);
  const [armed, setArmed] = useState<null | "soft" | "hard">(null);
  const [busy, setBusy] = useState(false);

  const route = routes.find((r) => r.id === routeId) as (Route & Partial<RouteDto>) | undefined;
  if (!route || !index) return null;

  const remove = async (hard: boolean): Promise<void> => {
    if (!modelId) return;
    setBusy(true);
    const previous = route;
    // Optimistic, and honest about which of the two actually happened.
    if (hard) removeRoute(route.id);
    else upsertRoute({ ...route, lifecycle: "removed", flowState: "unknown" });
    try {
      await runtime.dataApi.deleteRoute(modelId, route.id, { hard });
    } catch (err) {
      upsertRoute(previous);
      setDataError(
        err instanceof NotPersistedError
          ? `Routes are not stored yet (${err.reason}) — the removal lasts for the session only.`
          : err instanceof Error
            ? err.message
            : "The route was not removed.",
      );
    } finally {
      setBusy(false);
      setArmed(null);
    }
  };

  const blockers = routeVisibilityBlockers(route, view);
  const canShow = canShowRouteInView(route, blockers);
  const hiddenReasons = {
    layer: "Show all infrastructure is off.",
    kind: `The ${ROUTE_KIND_LABEL[route.kind]} switch is off.`,
    system: `The ${ROUTE_SYSTEM_LABEL[route.system]} switch is off.`,
    "active-only": "Active pipes and ducts only excludes this route.",
    date: view.renovationDate
      ? `This route is excluded on ${view.renovationDate}. ${runVisibilityReason(route, view.renovationDate)}`
      : "Removed routes are excluded from the current view.",
    draft: "The path editor is showing the draft.",
  };
  const airStream = classifyAirStream(route.medium, route.airStream);

  return (
    <div className="flex flex-col gap-4">
      <header>
        <h2 className="text-base font-semibold text-ink">{route.name}</h2>
        <p className="text-xs text-ink-3">
          {ROUTE_SYSTEM_LABEL[route.system]} · {ROUTE_KIND_LABEL[route.kind]}
          {route.medium ? ` · ${MEDIUM_LABELS[route.medium]}` : ""}
        </p>
        {route.modelRevisionId && !route.needsReconciliation && route.lifecycle !== "removed" &&
          !view.routeDraft && !editing && !busy && !armed && (
            <Link href={`/equipment/systems?route=${encodeURIComponent(route.id)}`} prefetch={false}
              className="mt-1 inline-flex min-h-11 items-center gap-1.5 rounded text-sm font-medium text-accent-text hover:underline md:min-h-9">
              <Network className="size-4" aria-hidden="true" />
              {route.systemId ? "Open linked system" : "Organize this route"}
            </Link>
          )}
      </header>

      <RoutePathSummary route={route} index={index} labels={view.labels} />

      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <Row label="Confidence" value={route.certainty} />
        <Row label="Lifecycle" value={route.lifecycle} />
        {airStream ? <Row label="Air stream" value={AIR_STREAM_STYLE[airStream].label} /> : null}
        {route.ductFitting ? <Row label="Inline fitting" value={DUCT_FITTING_LABELS[route.ductFitting]} /> : null}
        <Row label="Service status" value={
          route.flowState === "active" ? "In service" : route.flowState === "inactive" ? "Out of service" : "Unknown"
        } />
        <Row label="Flow direction" value={
          !route.flowDirection || route.flowDirection === "unknown"
            ? "Unknown"
            : `${route.flowDirection === "forward" ? "First to last point" : "Last to first point"} (${route.flowBasis})`
        } />
        <Row label="Length" value={`${polylineLength(route.points).toFixed(2)} m`} />
        <Row label="Points" value={String(route.points.length)} />
        {route.nominalSize ? <Row label="Nominal size" value={route.nominalSize} /> : null}
        {route.diameterM !== undefined ? (
          <Row label="Diameter" value={`${(route.diameterM * 1000).toFixed(0)} mm`} />
        ) : null}
        {route.depthM !== undefined ? (
          <Row label="Depth into structure" value={`${route.depthM.toFixed(3)} m`} />
        ) : null}
        {route.offsetFrom ? (
          <Row
            label="Offset"
            value={`${route.offsetFrom.offsetM.toFixed(3)} m from ${route.offsetFrom.surfaceId}`}
          />
        ) : null}
        {route.installedAt ? <Row label="Installed" value={route.installedAt} /> : null}
        {route.removedAt ? <Row label="Removed" value={route.removedAt} /> : null}
        <Row label="Photos" value={String(route.photoIds.length)} />
      </dl>

      <section aria-label="Route visibility" className="space-y-2 rounded-md border border-line bg-surface-2 p-2 text-xs">
        <p ref={visibilityStatus} role="status" tabIndex={-1} className="font-medium text-ink">
          {blockers.length === 0 ? "Included in this view" : "Hidden in this view"}
        </p>
        {blockers.length > 0 ? (
          <ul className="list-disc space-y-0.5 pl-4 text-ink-2">
            {blockers.map((blocker) => <li key={blocker}>{hiddenReasons[blocker]}</li>)}
          </ul>
        ) : null}
        {canShow ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                visibilityStatus.current?.focus({ preventScroll: true });
                showRouteInView(routeId);
              }}
            >
              Show route in this view
            </Button>
            <p className="text-ink-3">The switches apply to all routes that match the current view filters.</p>
          </>
        ) : null}
      </section>

      {route.note ? <p className="text-xs text-ink-2">{route.note}</p> : null}

      <p className="rounded-md border border-line bg-surface-2 p-2 text-xs text-ink-2">
        {CERTAINTY_LEGEND} Confidence here is <strong>{route.certainty}</strong>
        {route.certainty === "inferred" || route.certainty === "unknown"
          ? " — the line is a best guess, not a verified survey."
          : "."}
      </p>

      {route.needsReconciliation ? (
        <p className="rounded-md border border-due/45 bg-due-soft p-2 text-xs text-due">
          This route references a floor, room or surface the current model package no longer knows.
          Its polyline is intact; the ids need a human decision.
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void requestEditSwitch(runtime,()=>beginRouteDraft(route))}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-3"
        >
          <PencilLine aria-hidden="true" className="size-3.5" />
          Edit path
        </button>
        <button
          type="button"
          aria-expanded={editing}
          onClick={() => setEditing((v) => !v)}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-3"
        >
          <SquarePen aria-hidden="true" className="size-3.5" />
          {editing ? "Hide details" : "Edit details"}
        </button>
      </div>

      {editing ? <RouteFields routeId={routeId} /> : null}

      <div className="flex flex-col gap-2 border-t border-line pt-3">
        {armed === null ? (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setArmed("soft")}
              disabled={route.lifecycle === "removed"}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-3 disabled:opacity-50"
            >
              <Archive aria-hidden="true" className="size-3.5" />
              Mark removed
            </button>
            <button
              type="button"
              onClick={() => setArmed("hard")}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-3"
            >
              <Trash2 aria-hidden="true" className="size-3.5" />
              Delete — it was drawn wrongly
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-ink-2">
              {armed === "soft"
                ? "Mark this run as removed? It keeps its path, photos and dates, and reappears whenever the renovation date reaches back past its removal."
                : "Delete this run completely? Its points and photo links go with it. Use this only for a line that was never there — a run that was taken out should be marked removed instead."}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void remove(armed === "hard")}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-overdue/45 bg-surface px-3 text-xs font-medium text-overdue hover:bg-overdue-soft disabled:opacity-50"
              >
                {armed === "soft" ? <Archive aria-hidden="true" className="size-3.5" /> : <Trash2 aria-hidden="true" className="size-3.5" />}
                {armed === "soft" ? "Mark removed" : "Delete"}
              </button>
              <button
                type="button"
                onClick={() => setArmed(null)}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-3"
              >
                <X aria-hidden="true" className="size-3.5" />
                Keep
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
