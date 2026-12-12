import "server-only";
import { createHash } from "node:crypto";
import { readTx, type Db } from "@/db/client";
import { type CurrentPackage, manifestIndexOf } from "@/server/house-model/package";
import { listEndpoints } from "./endpoints";
import { listRoutes } from "./routes";

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** A package fingerprint covers the building, not edits to the household's pipes and ducts.
 * Read both halves together. A revised name, shape or link must invalidate exactly the same
 * data the headset receives. Project notes, photo IDs and uninstalled runs stay out. */
export function infrastructureSnapshot(db: Db, pkg: CurrentPackage, accountId: string) {
  const index = manifestIndexOf(pkg);
  const { routes, endpoints } = readTx(db, tx => ({
    routes: listRoutes(tx, pkg.modelId, index).routes,
    endpoints: listEndpoints(tx, pkg.modelId, index).endpoints,
  }));
  const data = {
    accountId, modelId: pkg.modelId, fingerprint: pkg.fingerprint,
    routes: routes.filter(r => (r.kind === "pipe" || r.kind === "duct") && r.lifecycle === "installed" && r.flowState === "active")
      .sort(byId).map(r => ({
        id: r.id, name: r.name, kind: r.kind, system: r.system, medium: r.medium, airStream: r.airStream,
        ductFitting: r.ductFitting, lifecycle: r.lifecycle, flowState: r.flowState, flowDirection: r.flowDirection,
        flowBasis: r.flowBasis, certainty: r.certainty, isEstimated: r.isEstimated, needsReconciliation: r.needsReconciliation,
        points: r.points, pointIds: r.pointIds, pointKinds: r.pointKinds, segments: r.segments, pointPlaces: r.pointPlaces,
        widthM: r.widthM, diameterM: r.diameterM, nominalSize: r.nominalSize, depthM: r.depthM,
        fromEndpointId: r.fromEndpointId, toEndpointId: r.toEndpointId, endpoints: r.endpoints,
      })),
    endpoints: endpoints.sort(byId).map(e => ({
      id: e.id, name: e.name, kind: e.kind, position: e.position, assetId: e.assetId,
      modelNodeId: e.modelNodeId, needsReconciliation: e.needsReconciliation,
    })),
  };
  return { ...data, infrastructureRevision: createHash("sha256").update(JSON.stringify(data)).digest("hex") };
}
