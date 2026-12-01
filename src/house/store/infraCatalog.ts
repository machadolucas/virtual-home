import type { HouseRuntime } from "../runtime";
import type { HouseStore } from "./createHouseStore";
import type { InfraCatalogLoad } from "./slices/route";
import { NotPersistedError } from "./dataApi";

type CatalogRuntime = Pick<HouseRuntime, "store" | "dataApi">;

/** Keep saves, removals and edits made while the server was preparing a list. */
function mergeSinceRequest<T extends { id: string }>(remote: T[], before: T[], current: T[]): T[] {
  if (before === current) return remote;
  const original = new Map(before.map(row => [row.id, row]));
  const latest = new Map(current.map(row => [row.id, row]));
  const merged = new Map(remote.map(row => [row.id, row]));
  for (const id of original.keys()) if (!latest.has(id)) merged.delete(id);
  for (const row of current) if (original.get(row.id) !== row) merged.set(row.id, row);
  return [...merged.values()];
}

async function loadCatalog<T extends { id: string }>(
  runtime: CatalogRuntime,
  key: "endpointCatalogLoad" | "routeCatalogLoad",
  retry: boolean,
  rows: (state: HouseStore) => T[],
  list: (modelId: string) => Promise<T[]>,
  patch: (rows: T[]) => Partial<HouseStore>,
) {
  const { store } = runtime;
  const before = store.getState();
  const { modelId, fingerprint } = before;
  if (!modelId || !fingerprint) return;
  const previous = before[key];
  if (previous?.modelId === modelId && previous.fingerprint === fingerprint &&
    (previous.status !== "error" || !retry)) return;
  const request: InfraCatalogLoad = { modelId, fingerprint, status: "loading" };
  store.setState({
    [key]: request,
    ...(key === "routeCatalogLoad" && previous?.error && before.dataError === previous.error ? { dataError: null } : {}),
  });
  try {
    const result = await list(modelId);
    const current = store.getState();
    if (current[key] !== request) return;
    store.setState({
      ...patch(mergeSinceRequest(result, rows(before), rows(current))),
      [key]: { ...request, status: "ready" },
    });
  } catch (cause) {
    if (store.getState()[key] !== request) return;
    const error = cause instanceof NotPersistedError && key === "routeCatalogLoad"
      ? "Infrastructure routes are not stored yet. Anything drawn here lasts for this session."
      : cause instanceof Error ? cause.message : "The list could not be loaded.";
    store.setState({
      [key]: { ...request, status: "error", error },
      ...(key === "routeCatalogLoad" ? { dataError: error } : {}),
    });
  }
}

export function loadHouseEndpoints(runtime: CatalogRuntime, retry = false) {
  return loadCatalog(runtime, "endpointCatalogLoad", retry, state => state.endpoints,
    modelId => runtime.dataApi.listEndpoints(modelId), endpoints => ({ endpoints }));
}

export function loadHouseRoutes(runtime: CatalogRuntime, retry = false) {
  return loadCatalog(runtime, "routeCatalogLoad", retry, state => state.routes,
    modelId => runtime.dataApi.listRoutes(modelId), routes => ({ routes }));
}
