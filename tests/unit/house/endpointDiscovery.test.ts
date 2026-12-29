import { describe, expect, it } from "vitest";
import type { EndpointDto } from "@/features/projects/wire";
import { EMPTY_LABEL_PREFERENCES } from "@/house/model/labelPreferences";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { propertyRows, propertyTerms, runsByEndpoint, visibleEndpointRows } from "@/house/model/propertySearch";
import { buildPropertyTree } from "@/house/model/propertyTree";
import type { RouteSave } from "@/house/store/dataApi";
import { FIXTURE_DIR, loadManifest } from "./glb";

const index = buildManifestIndex(loadManifest(FIXTURE_DIR));
const tree = buildPropertyTree({ index, placements: [], routes: [], furnishings: [], labelPreferences: EMPTY_LABEL_PREFERENCES });
const entries = propertyRows(tree, index);

const vent: EndpointDto = {
  id: "vent", name: "Éast vent", kind: "terminal", modelNodeId: "r-l-a",
  locationId: null, assetId: null, position: null, notes: null, needsReconciliation: false,
};
const missing: EndpointDto = { ...vent, id: "old", name: "East vent spare", modelNodeId: "old-room", needsReconciliation: true };
const loose: EndpointDto = { ...vent, id: "loose", name: "Loose vent", modelNodeId: null, position: [1, 1, 1] };
const route: RouteSave = {
  id: "east", name: "East", modelId: "fixture-house", kind: "duct", system: "ventilation", points: [[1, 1, 1], [1, 1, 2]],
  segments: [{ roomId: "r-l-a", floorId: "f-lower" }], certainty: "measured", lifecycle: "installed", endpoints: [], photoIds: [],
};

describe("endpoint discovery", () => {
  it("searches across the property with folded terms, ranked names and confirmed place aliases", () => {
    const candidates = [missing, loose, vent];
    const roomB = tree.get("room:r-l-b");
    const find = (query: string) => visibleEndpointRows(candidates, entries, roomB, propertyTerms(query)).map(row => row.endpoint.id);
    expect(find("east vent")).toEqual(["vent", "old"]);
    expect(find("huone a east")).toEqual(["vent"]);
    expect(find("loose vent")).toEqual(["loose"]);
    expect(find("")).toEqual([]);
    expect(visibleEndpointRows(candidates, entries, tree.get("floor:f-lower"), [])).toMatchObject([{ endpoint: vent, location: "Room A" }]);
  });

  it("returns both directions of explicit links, one result per run at a loop, and no inferred links", () => {
    const linked = [
      { ...route, id: "to", name: "C", toEndpointId: vent.id },
      { ...route, id: "from", name: "B", fromEndpointId: vent.id },
      { ...route, id: "loop", name: "A", fromEndpointId: vent.id, toEndpointId: vent.id },
      { ...route, id: "past", name: "D", fromEndpointId: vent.id, toEndpointId: missing.id, lifecycle: "removed" as const },
    ];
    const connections = runsByEndpoint([...linked, route]);
    expect(connections.get(vent.id)?.map(run => run.id)).toEqual(["loop", "from", "to", "past"]);
    expect(connections.get(missing.id)?.map(run => run.id)).toEqual(["past"]);
    expect(connections.has(loose.id)).toBe(false);
  });

  it("leaves a stale endpoint at property level even if a current room reuses its node ID", () => {
    const stale = { ...vent, needsReconciliation: true };
    expect(visibleEndpointRows([stale], entries, tree.get("room:r-l-a"), [])).toEqual([]);
    expect(visibleEndpointRows([stale], entries, undefined, propertyTerms("huone east"))).toEqual([]);
    expect(visibleEndpointRows([stale], entries, undefined, propertyTerms("east"))).toMatchObject([
      { endpoint: stale, location: undefined },
    ]);
  });
});
