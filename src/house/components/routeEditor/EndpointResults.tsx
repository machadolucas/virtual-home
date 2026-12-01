"use client";
import Link from "next/link";
import { useMemo } from "react";
import { ENDPOINT_KIND_SHORT } from "@/features/projects/infraEndpoint";
import type { EndpointDto } from "@/features/projects/wire";
import { runsByEndpoint } from "@/house/model/propertySearch";
import { useHouseRuntime } from "@/house/hooks/useHouseStore";
import type { RouteSave } from "@/house/store/dataApi";
import { requestEditSwitch } from "../edit/confirmSwitch";
import { useFurnishings } from "../furnishings/FurnishingsProvider";

export function EndpointResults({ rows, routes, onInspect }: {
  rows: readonly { endpoint: EndpointDto; location?: string }[];
  /** Only a fully loaded catalog can establish that an endpoint has no recorded connections. */
  routes?: readonly RouteSave[];
  onInspect?: () => void;
}) {
  const runtime = useHouseRuntime();
  const furniture = useFurnishings();
  const connections = useMemo(() => runsByEndpoint(routes ?? []), [routes]);

  function inspectRun(endpointId: string, routeId: string) {
    void requestEditSwitch(runtime, () => {
      // Saving the previous edit can change the connection while the switch prompt is open.
      const current = runtime.store.getState();
      const run: RouteSave | undefined = current.routes.find(route => route.id === routeId);
      if (!current.endpoints.some(endpoint => endpoint.id === endpointId) ||
        !run || (run.fromEndpointId !== endpointId && run.toEndpointId !== endpointId)) {
        current.announce("This connection is no longer recorded.");
        return;
      }
      furniture.select(null);
      runtime.select({ kind: "route", id: run.id });
      onInspect?.();
    });
  }

  return (
    <ul aria-label="Infrastructure endpoints" className="divide-y divide-line">
      {rows.map(({ endpoint, location }) => {
        const runs = connections.get(endpoint.id) ?? [];
        return (
          <li key={endpoint.id} className="min-w-0 space-y-1 px-1 py-2 text-xs">
            <h4 className="break-words font-medium text-ink">{endpoint.name}</h4>
            <p className="text-ink-3">{[
              ENDPOINT_KIND_SHORT[endpoint.kind], location, endpoint.needsReconciliation && "Location needs review",
            ].filter(Boolean).join(" · ")}</p>
            {runs.length > 0 ? <>
              <p className="text-ink-2">Connected runs</p>
              <ul aria-label={`Connected runs for ${endpoint.name}`}>
                {runs.map(run => (
                  <li key={run.id}>
                    <button type="button" className="min-h-11 break-words text-left font-medium text-accent-text hover:underline md:min-h-8"
                      onClick={() => inspectRun(endpoint.id, run.id)}>
                      {run.name}
                      {run.lifecycle !== "installed" && <span className="font-normal text-ink-3"> · {run.lifecycle}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </> : routes && <p className="text-ink-3">No connected runs recorded.</p>}
            {endpoint.assetId && (
              <Link href={`/equipment/${encodeURIComponent(endpoint.assetId)}`} scroll={false} prefetch={false}
                aria-label={`Open unit for ${endpoint.name}`}
                className="inline-flex min-h-11 items-center text-accent-text hover:underline md:min-h-8">Open unit</Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}
