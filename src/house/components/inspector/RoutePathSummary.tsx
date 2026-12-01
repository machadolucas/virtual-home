"use client";
import type { HouseLabelPreferences } from "../../model/labelPreferences";
import type { ManifestIndex } from "../../model/manifestIndex";
import { recordedRoutePlaces } from "../../model/recordedRoutePlaces";
import type { Route } from "../../model/types";
import { Button } from "@/ui";
import { useEndpoints } from "../routeEditor/useEndpoints";

export function RoutePathSummary({ route, index, labels }: {
  route: Route; index: ManifestIndex; labels: HouseLabelPreferences;
}) {
  const places = recordedRoutePlaces(route, index, labels);
  const sequence = (
    <ol aria-label="Places in recorded order" className="list-decimal space-y-0.5 pl-5 text-ink-2">
      {places.map((place, i) => <li key={i} className="[overflow-wrap:anywhere]">{place}</li>)}
    </ol>
  );
  return (
    <section aria-label="Recorded path" className="space-y-2 text-sm">
      <h3 className="font-semibold">Recorded path</h3>
      {route.isEstimated && <p className="text-xs text-due">Estimated path</p>}
      {places.length > 4 ? (
        <details>
          <summary className="cursor-pointer py-1">
            First {places[0]}. Last {places.at(-1)}. <span className="text-xs text-ink-3">All {places.length} places</span>
          </summary>
          {sequence}
        </details>
      ) : places.length ? sequence : <p className="text-ink-3">No point locations recorded.</p>}
      {route.fromEndpointId || route.toEndpointId
        ? <LinkedEndpoints first={route.fromEndpointId} last={route.toEndpointId} />
        : <p className="text-xs text-ink-3">No endpoints linked.</p>}
    </section>
  );
}

function LinkedEndpoints({ first, last }: { first?: string | null; last?: string | null }) {
  const { endpoints, loading, loadError, retry } = useEndpoints();
  function name(id: string | null | undefined) {
    if (!id) return "No endpoint linked";
    return endpoints.find(endpoint => endpoint.id === id)?.name ?? (loading ? "Loading…" : "Linked endpoint unavailable");
  }
  return (
    <>
      <dl aria-busy={loading} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-ink-3">First endpoint</dt><dd className="[overflow-wrap:anywhere]">{name(first)}</dd>
        <dt className="text-ink-3">Last endpoint</dt><dd className="[overflow-wrap:anywhere]">{name(last)}</dd>
      </dl>
      {loadError && <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
        <span>Endpoint names could not be loaded.</span>
        <Button size="sm" variant="secondary" onClick={retry}>Retry endpoint names</Button>
      </div>}
    </>
  );
}
