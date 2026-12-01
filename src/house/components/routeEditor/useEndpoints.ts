"use client";
import { useCallback, useEffect, useState } from "react";
import type { EndpointDto, EndpointWrite } from "@/features/projects/wire";
import { NotPersistedError, type SavedEndpoint } from "@/house/store/dataApi";
import { useHouseRuntime, useHouseStore, useShallow } from "../../hooks/useHouseStore";
import { loadHouseEndpoints, loadHouseRoutes } from "../../store/infraCatalog";

export interface EndpointCatalog {
  endpoints: EndpointDto[];
  /** True until the first fetch has answered, so an empty list can say which empty it is. */
  loading: boolean;
  loadError: string | null;
  /** A message to show the user, already written for them. `null` when nothing is wrong. */
  error: string | null;
  retry(): void;
  save(endpoint: EndpointWrite): Promise<SavedEndpoint | null>;
  remove(endpointId: string): Promise<boolean>;
}

export function useEndpoints(): EndpointCatalog {
  const runtime = useHouseRuntime();
  const { endpoints, modelId, fingerprint, load } = useHouseStore(
    useShallow((s) => ({
      endpoints: s.endpoints,
      load: s.endpointCatalogLoad,
      modelId: s.modelId,
      fingerprint: s.fingerprint,
    })),
  );
  const [writeError, setWriteError] = useState<{ fingerprint: string; message: string } | null>(null);
  const retry = useCallback(() => { void loadHouseEndpoints(runtime, true); }, [runtime]);
  useEffect(() => {
    void loadHouseEndpoints(runtime);
  }, [runtime, modelId, fingerprint]);

  const save = useCallback(
    async (endpoint: EndpointWrite): Promise<SavedEndpoint | null> => {
      if (!modelId || !fingerprint) return null;
      setWriteError(null);
      try {
        const stored = await runtime.dataApi.saveEndpoint(modelId, fingerprint, endpoint);
        const current = runtime.store.getState();
        if (current.modelId !== modelId || current.fingerprint !== fingerprint) return null;
        current.upsertEndpoint(stored);
        return stored;
      } catch (err) {
        if (runtime.store.getState().fingerprint !== fingerprint) return null;
        setWriteError({ fingerprint, message: err instanceof NotPersistedError ? err.reason :
          err instanceof Error ? err.message : "The endpoint was not saved." });
        return null;
      }
    },
    [runtime, modelId, fingerprint],
  );

  const remove = useCallback(
    async (endpointId: string): Promise<boolean> => {
      if (!modelId || !fingerprint) return false;
      setWriteError(null);
      try {
        await runtime.dataApi.deleteEndpoint(modelId, endpointId);
        const current = runtime.store.getState();
        if (current.modelId !== modelId || current.fingerprint !== fingerprint) return false;
        current.removeEndpoint(endpointId);
        // A list requested before the delete may still include the endpoint or its links.
        if (current.endpointCatalogLoad?.status === "loading") {
          runtime.store.setState({ endpointCatalogLoad: null });
          void loadHouseEndpoints(runtime);
        }
        if (current.routeCatalogLoad?.status === "loading") {
          runtime.store.setState({ routeCatalogLoad: null });
          void loadHouseRoutes(runtime);
        }
        return true;
      } catch (err) {
        setWriteError({ fingerprint, message: err instanceof Error ? err.message : "The endpoint was not removed." });
        return false;
      }
    },
    [runtime, modelId, fingerprint],
  );

  const loading = modelId !== null && (!load || load.status === "loading");
  const loadError = load?.error ?? null;
  const error = (writeError?.fingerprint === fingerprint ? writeError?.message : null) ?? loadError;
  return { endpoints, loading, loadError, error, retry, save, remove };
}

export interface EquipmentHit {
  assetId: string;
  label: string;
  secondary: string | null;
}

/**
 * Equipment matching `query`, for the "link an existing unit" picker.
 *
 * The household search index answers this already (`/api/search?q=`), and reusing it means the
 * endpoint form finds a unit by its model number the same way the header search does. It is
 * capped per group, which is why the caller shows "narrow it" rather than claiming a complete list.
 */
export async function searchEquipment(
  query: string,
  signal?: AbortSignal,
): Promise<{ hits: EquipmentHit[]; hasMore: boolean }> {
  const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (!res.ok) throw new Error(`equipment search → ${res.status}`);
  const body = (await res.json()) as {
    groups?: Array<{
      kind: string;
      hits: Array<{ id: string; label: string; secondary: string | null }>;
      hasMore: boolean;
    }>;
  };
  const group = body.groups?.find((g) => g.kind === "equipment");
  return {
    hits: (group?.hits ?? []).map((h) => ({
      assetId: h.id,
      label: h.label,
      secondary: h.secondary,
    })),
    hasMore: group?.hasMore ?? false,
  };
}
