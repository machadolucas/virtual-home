import { expect, it, vi } from "vitest";
import type { EndpointDto } from "@/features/projects/wire";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import type { Route } from "@/house/model/types";
import { createHouseStore } from "@/house/store/createHouseStore";
import { createMemoryDataApi } from "@/house/store/dataApi";
import { loadHouseEndpoints, loadHouseRoutes } from "@/house/store/infraCatalog";
import { FIXTURE_DIR, loadManifest } from "./glb";

const index = buildManifestIndex(loadManifest(FIXTURE_DIR));
const pkg = { modelId: index.modelId, fingerprint: "fixture-v1", index, diagnostics: [], issues: [], missingAssetIds: [], tier0AssetIds: [] };
const end: EndpointDto = { id: "inlet", name: "Fixture inlet", kind: "terminal", assetId: null, locationId: null,
  position: null, modelNodeId: "r-l-a", needsReconciliation: false, notes: null };
const run: Route = { id: "run", name: "Fixture run", modelId: index.modelId, system: "ventilation", kind: "duct",
  points: [[0, 0, 0], [1, 0, 0]], segments: [{ roomId: null, floorId: null }], endpoints: [], photoIds: [],
  fromEndpointId: end.id, toEndpointId: end.id, lifecycle: "installed", certainty: "inferred" };

function fixture() {
  const store = createHouseStore();
  store.getState().setPackage(pkg);
  return { store, dataApi: createMemoryDataApi({ endpoints: [end], routes: [run] }) };
}

it("shares an in-flight lookup and a successful empty catalog between consumers", async () => {
  const r = fixture();
  let finish!: (rows: EndpointDto[]) => void;
  const read = vi.spyOn(r.dataApi, "listEndpoints").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const first = loadHouseEndpoints(r);
  await loadHouseEndpoints(r);
  expect(r.store.getState().endpointCatalogLoad?.status).toBe("loading");
  finish([]);
  await first;
  await loadHouseEndpoints(r);
  expect(read).toHaveBeenCalledTimes(1);
  expect(r.store.getState()).toMatchObject({ endpoints: [], endpointCatalogLoad: { status: "ready" } });
});

it("drops a late reply from another model revision even when two revisions use the same endpoint id", async () => {
  const r = fixture();
  let finish!: (rows: EndpointDto[]) => void;
  vi.spyOn(r.dataApi, "listEndpoints").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue([{ ...end, name: "Current inlet" }]);
  const obsolete = loadHouseEndpoints(r);
  r.store.getState().setPackage({ ...pkg, fingerprint: "fixture-v2" });
  await loadHouseEndpoints(r);
  finish([end]);
  await obsolete;
  expect(r.store.getState().endpoints.map(row => row.name)).toEqual(["Current inlet"]);
});

it("retains concurrent changes when a snapshot arrives, including deletions", async () => {
  const r = fixture();
  const other = { ...end, id: "other", name: "Other inlet" };
  r.store.getState().setEndpoints([end, other]);
  let finish!: (rows: EndpointDto[]) => void;
  vi.spyOn(r.dataApi, "listEndpoints").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = loadHouseEndpoints(r);
  r.store.getState().removeEndpoint(end.id);
  r.store.getState().upsertEndpoint({ ...other, name: "Renamed" });
  r.store.getState().upsertEndpoint({ ...end, id: "added" });
  finish([end, other, { ...end, id: "remote" }]);
  await pending;
  expect(r.store.getState().endpoints.map(row => [row.id, row.name])).toEqual([
    ["other", "Renamed"], ["remote", end.name], ["added", end.name],
  ]);
});

it("shows a failed route lookup, retries once and clears only its own error", async () => {
  const r = fixture();
  const list = vi.spyOn(r.dataApi, "listRoutes").mockRejectedValueOnce(new Error("Fixture route timeout"));
  await loadHouseRoutes(r);
  await loadHouseRoutes(r);
  expect(list).toHaveBeenCalledTimes(1);
  expect(r.store.getState()).toMatchObject({ routeCatalogLoad: { status: "error" }, dataError: "Fixture route timeout" });
  r.store.getState().setDataError("Another error");
  await loadHouseRoutes(r, true);
  expect(r.store.getState()).toMatchObject({ routes: [run], routeCatalogLoad: { status: "ready" }, dataError: "Another error" });
});

it("retains the path and its draft after an endpoint is removed, including when a draft is discarded", async () => {
  const r = fixture();
  await loadHouseRoutes(r);
  r.store.getState().beginRouteDraft(run);
  r.store.getState().setRoutePoint(0, [0.2, 0, 0]);
  await r.dataApi.deleteEndpoint(pkg.modelId, end.id);
  r.store.getState().removeEndpoint(end.id);
  expect(r.store.getState().routeDraft).toMatchObject({ fromEndpointId: null, toEndpointId: null, points: [[0.2, 0, 0], [1, 0, 0]] });
  r.store.getState().cancelRouteDraft();
  expect(r.store.getState().routes).toEqual([{ ...run, fromEndpointId: null, toEndpointId: null }]);
  expect(await r.dataApi.listRoutes(pkg.modelId)).toEqual(r.store.getState().routes);
});
