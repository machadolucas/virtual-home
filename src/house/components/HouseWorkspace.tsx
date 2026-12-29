"use client";
/**
 * The workspace shell: three landmark regions (tree · canvas · inspector) around one store and one
 * runtime, plus everything that has to happen exactly once — package discovery, data hydration,
 * the HA stream, the URL sync and the keyboard map.
 *
 * The 3D canvas is a lazily-imported leaf behind an error boundary, so a WebGL failure or an
 * invalid package degrades to `<SetupState>` and never takes the rest of the app with it. Every
 * 3D-only capability has a non-3D route: the tree focuses floors and selects rooms, search finds
 * equipment, the inspector edits placements numerically, and the colour picker lists a room's
 * surfaces by name.
 *
 * `F6` cycles the regions; the shortcut map (§11.2) is registered on this element, not on
 * `window`, so the rest of the app is unaffected when the workspace is not focused.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { toast } from "@/ui/Toast";
import { MAX_EXPLODE_GAP } from "@/house/model/explodeGroups";
import { cutRange } from "@/house/model/framingBoxes";
import { EMPTY_VENTILATION_FEEDBACK, type VentilationFeedbackConfig } from "@/domain/ventilationFeedback";
import { DEFAULT_HOUSE_BACKGROUND, type HouseBackground } from "@/house/model/background";
import type { DaylightHaEntity } from "@/house/model/daylight";
import type { Selection } from "@/house/model/types";
import { loadHouseRoutes } from "../store/infraCatalog";
import { createRuntime, type HouseRuntime } from "@/house/runtime";
import type { CanvasTool } from "@/house/store/slices/view";
import { createHouseStore } from "@/house/store/createHouseStore";
import {
  applyAppearanceWrites,
  createMemoryDataApi,
  createResilientDataApi,
  createRestDataApi,
  NotPersistedError,
  type ColorOverrideWrite,
  type SurfaceAppearance,
} from "@/house/store/dataApi";
import { connectHaSse } from "@/house/store/haSse";
import { placementEntityReference, type HaEntityReference } from "@/house/store/haStore";
import { houseUrlNavigation } from "@/house/store/locateUrl";
import {
  floorIdByIndex,
  isTypingTarget,
  useKeyboardShortcuts,
  type ShortcutHandlers,
} from "../hooks/useKeyboardShortcuts";
import { HouseRuntimeContext, useHouseStore, useShallow } from "../hooks/useHouseStore";
import { useModelPackage } from "../hooks/useModelPackage";
import { installSurveyFixture } from "../test/surveyFixture";
import { useIsPhone } from "../hooks/useReducedMotion";
import { setPanelCollapsed, usePanelLayout } from "../hooks/usePanelLayout";
import { HouseCanvasLazy } from "./HouseCanvasLazy";
import { HouseCanvasBoundary } from "./HouseErrorBoundary";
import { DesktopCanvasHelp, type DesktopHelp } from "./CanvasHints";
import { EditSwitchDialog } from "./edit/EditSwitchDialog";
import { requestEditSwitch } from "./edit/confirmSwitch";
import { ScopedBrowser } from "./ScopedBrowser";
import { SelectionDetails } from "./SelectionDetails";
import { ToolPalette } from "./ToolPalette";
import { SetupState } from "./SetupState";
import { ViewControls } from "./ViewControls";
import { FloorControls } from "./ViewToolbar";
import { rememberRenderingPreferences } from "../store/renderingPreferences";
import { RoutePath3D } from "./routeEditor/RoutePath3D";
import { SnapReadoutOverlay } from "./edit/SnapIndicator";
import { PhoneHouse } from "./phone/PhoneHouse";
import { IconButton } from "@/ui";
import { PanelResizeHandle, usePanelWidths } from "./PanelResizeHandle";
import { FullscreenSurface } from "@/ui/FullscreenSurface";
import { cn } from "@/ui/cn";
import {
  PanelLeftClose,
  PanelLeftOpen,
  X,
  PanelRightOpen,
} from "lucide-react";
import { FurnishingsProvider, useFurnishings } from "./furnishings/FurnishingsProvider";
import { FurnitureEditorProvider, useFurnitureEditor } from "./furnishings/FurnitureEditorContext";
import { DaylightHaProvider } from "./DaylightHaContext";
import { VentilationFeedbackProvider } from "./VentilationFeedbackContext";

export interface HouseWorkspaceProps {
  userId?: string;
  /** From the server: the installed package's model id, or `null` when nothing is installed. */
  modelId: string | null;
  /**
   * From the server: the household's 3D background. Passed in rather than fetched so the very
   * first paint of the canvas host is already the chosen background — a default painted for one
   * frame and then replaced is a visible flash.
   */
  background?: HouseBackground;
  /** Rename-safe HA identities that already have a worker-maintained live state cache. */
  daylightHaEntities?: readonly DaylightHaEntity[];
  ventilationFeedback?: VentilationFeedbackConfig;
}

/** Appearance edits are batched after the controls settle. */
const COLOR_SAVE_DEBOUNCE_MS = 600;
const COLOR_SAVE_BATCH_LIMIT = 500;

export function HouseWorkspace({
  userId,
  modelId,
  background = DEFAULT_HOUSE_BACKGROUND,
  daylightHaEntities = [],
  ventilationFeedback = EMPTY_VENTILATION_FEEDBACK,
}: HouseWorkspaceProps) {
  const runtime = useMemo<HouseRuntime>(() => {
    const store = createHouseStore({ background });
    const local = createMemoryDataApi();
    const dataApi = createResilientDataApi(createRestDataApi(), local);
    return createRuntime({
      userId,
      store,
      dataApi,
      base: modelId ? `/api/house-model/${encodeURIComponent(modelId)}` : "",
    });
    // `background` seeds the store once; later changes come from the control, not from a remount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId, userId]);

  if (!modelId)
    return (
      <div className="h-full p-4">
        <SetupState
          phase="idle"
          modelId={null}
          fingerprint={null}
          diagnostics={[]}
          issues={[]}
          missingAssetIds={[]}
          failedAssetIds={[]}
          fatal={null}
        />
      </div>
    );

  return (
    <HouseRuntimeContext.Provider value={runtime}>
      <DaylightHaProvider entities={daylightHaEntities}>
        <VentilationFeedbackProvider config={ventilationFeedback}>
          <FurnishingsProvider>
            <FurnitureEditorProvider><FullscreenSurface><WorkspaceBody runtime={runtime} ventilationFeedback={ventilationFeedback} /><EditSwitchDialog runtime={runtime} /></FullscreenSurface></FurnitureEditorProvider>
          </FurnishingsProvider>
        </VentilationFeedbackProvider>
      </DaylightHaProvider>
    </HouseRuntimeContext.Provider>
  );
}

function WorkspaceBody({
  runtime,
  ventilationFeedback,
}: {
  runtime: HouseRuntime;
  ventilationFeedback: VentilationFeedbackConfig;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const canvasRegionRef = useRef<HTMLDivElement>(null);
  const viewControlsRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLDivElement>(null);
  const inspectorDetailsRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [help, setHelp] = useState<DesktopHelp>({ open: false, view: "gestures" });
  const helpOpener = useRef<HTMLElement | null>(null);
  const changeHelp = useCallback((next: DesktopHelp, from?: HTMLElement | null) => {
    if (from !== undefined) helpOpener.current = from;
    setHelp(next);
  }, []);
  const phone = useIsPhone();
  const helpActive = !phone && help.open;
  const { busy: furnishingsBusy, selectedId: furnitureSelected, select: selectFurniture } = useFurnishings();
  const furnitureEditor = useFurnitureEditor();
  const furnitureOpen = !!furnitureEditor.draft || furnitureEditor.catalogOpen;

  useEffect(() => {
    try { return rememberRenderingPreferences(runtime.store, window.localStorage); }
    catch { /* Some browsers deny access to localStorage entirely. */ }
  }, [runtime]);

  const { reload } = useModelPackage(runtime);
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_VH_TEST_HOOK === "1") return installSurveyFixture(runtime);
  }, [runtime]);
  const placementLoad = useDataHydration(runtime);
  useColorPersistence(runtime);
  useHaStream(runtime, ventilationFeedback);
  useUrlSync(runtime, placementLoad);
  useSelectionAnnouncement(runtime);

  const state = useHouseStore(
    useShallow((s) => ({
      selection: s.selection,
      newRoute: s.routeDraftIsNew,
      phase: s.phase,
      modelId: s.modelId,
      fingerprint: s.fingerprint,
      diagnostics: s.diagnostics,
      issues: s.issues,
      missingAssetIds: s.missingAssetIds,
      failedAssetIds: s.failedAssetIds,
      fatal: s.fatal,
      announcement: s.announcement,
      editing: s.editing !== null,
      adjusting: !!s.editing?.placementId,
      editorSaving: s.editorSaving,
      routeDraft: s.routeDraft !== null,
      tool: s.tool,
      cameraOverride: s.cameraOverride,
    })),
  );

  const focusSearch = useCallback(() => {
    setPanelCollapsed("tree", false);
    requestAnimationFrame(() => searchRef.current?.focus());
  }, []);
  const showHelp = useCallback(() => {
    if (phone) return;
    changeHelp({ open: true, view: "shortcuts" }, document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }, [changeHelp, phone]);
  const handlers = useShortcutHandlers(runtime, focusSearch, showHelp);
  const immersive = useHouseStore((s) => s.immersiveMode);
  useKeyboardShortcuts(rootRef, handlers, !state.fatal && !immersive && !helpActive, phone);
  useRegionCycling(rootRef, [treeRef, canvasRegionRef, inspectorRef], !helpActive);
  useToolCamera(runtime, !helpActive);
  const panels = usePanelLayout();
  const panelWidths = usePanelWidths();
  useEffect(() => runtime.store.subscribe((next, previous) => {
    if ((next.editing && !previous.editing) || (next.routeDraft && !previous.routeDraft) || (next.selection && next.selection !== previous.selection))
      setPanelCollapsed("inspector", false);
  }), [runtime]);

  const setupRequired = state.phase === "failed" || !!state.fatal;
  useLayoutEffect(() => {
    if (phone || setupRequired) return;
    const workspace = rootRef.current;
    const controls = viewControlsRef.current;
    if (!workspace || !controls) return;
    const property = "--vh-house-toolbar-bottom";
    const measure = () => {
      const bottom = controls.getBoundingClientRect().bottom - workspace.getBoundingClientRect().top;
      const value = `${Math.ceil(bottom)}px`;
      if (workspace.style.getPropertyValue(property) !== value) workspace.style.setProperty(property, value);
    };
    // Only the absolute inspector uses this value, so moving it cannot change the measured boxes.
    const observer = new ResizeObserver(measure);
    observer.observe(controls);
    observer.observe(workspace);
    measure();
    return () => {
      observer.disconnect();
      workspace.style.removeProperty(property);
    };
  }, [phone, setupRequired]);

  if (setupRequired)
    return (
      <div className="h-full p-4">
        <SetupState
          phase={state.phase}
          modelId={state.modelId}
          fingerprint={state.fingerprint}
          diagnostics={state.diagnostics}
          issues={state.issues}
          missingAssetIds={state.missingAssetIds}
          failedAssetIds={state.failedAssetIds}
          fatal={state.fatal}
          onRetry={reload}
        />
      </div>
    );

  if (phone) return <PhoneHouse workspaceRef={rootRef} />;

  const detailsPosition = "absolute right-4 top-[var(--vh-house-toolbar-bottom,3.5rem)] z-20 mt-2";
  return (
    <div
      ref={rootRef}
      data-testid="vh-workspace"
      className="relative flex h-full min-h-0 gap-2 bg-paper p-2"
      // The shortcut listener lives here; the element is focusable so F6 has somewhere to land.
      tabIndex={-1}
    >
      {panels.collapsed.tree ? <PanelRail side="left" label="Show house browser" onExpand={() => panels.toggle("tree")} /> : null}
      <aside ref={treeRef} aria-label="Property browser" style={{width:panelWidths.tree,maxWidth:"32%",display:panels.collapsed.tree?"none":undefined}} className="relative flex shrink-0 flex-col overflow-hidden rounded-lg border border-line bg-surface">
        <PanelHeader title="Property" collapseLabel="Collapse house browser" icon={<PanelLeftClose aria-hidden="true"/>} disabled={furnishingsBusy} onCollapse={()=>panels.toggle("tree")} />
        <PanelResizeHandle panel="tree" />
        <div className="min-h-0 flex-1 overflow-y-auto p-3"><ScopedBrowser searchRef={searchRef}/></div>
      </aside>

      <section
        ref={canvasRegionRef}
        role="application"
        tabIndex={0}
        aria-label="House 3D view"
        aria-describedby="vh-canvas-help"
        className="flex min-w-0 flex-1 flex-col gap-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <p id="vh-canvas-help" className="sr-only">
          Arrow keys orbit the camera, Shift and the arrow keys pan, plus and minus zoom. Press 1,
          2 or 3 to focus a floor in 3D, 0 for the whole property, P for a top-down plan, and question
          mark for the full list of shortcuts.
        </p>
        <div
          className={cn(
            "relative min-h-0 flex-1",
            // The pointer says what the tool will do before the user commits to a gesture.
            state.cameraOverride || state.tool === "orbit" || state.tool === "pan"
              ? "[&_canvas]:cursor-grab [&_canvas]:active:cursor-grabbing"
              : state.tool === "place"
                ? "[&_canvas]:cursor-crosshair"
                : "[&_canvas]:cursor-default",
          )}
        >
          <HouseCanvasBoundary>
            <CanvasWithBackground />
          </HouseCanvasBoundary>
          <ToolPalette />
          <div ref={viewControlsRef} className="absolute right-2 top-2 z-10 max-w-[calc(100%-4rem)]">
            <ViewControls inspectorDetailsRef={inspectorDetailsRef}
              help={<DesktopCanvasHelp help={help} onChange={changeHelp} opener={helpOpener} />} />
          </div>
          <FloorControls />
          <SnapReadoutOverlay />
          {state.routeDraft ? <RoutePath3D /> : null}
          <LoadProgress />
        </div>
      </section>

      {(state.selection || furnitureSelected || state.adjusting || (state.routeDraft && !state.newRoute) || furnitureEditor.draft?.id) ? <aside
        ref={inspectorRef} aria-label="Inspector"
        style={{width:panelWidths.inspector,maxWidth:"min(38%, 28rem)",display:panels.collapsed.inspector?"none":undefined}}
        className={cn(detailsPosition, "flex max-h-[calc(100%_-_var(--vh-house-toolbar-bottom,3.5rem)_-_1.5rem)] flex-col overflow-hidden rounded-lg border border-line bg-surface/95 shadow-pop backdrop-blur")}
      >
        <PanelHeader title={furnitureOpen?"Furniture details":state.editing?"Edit in 3D":state.routeDraft?"Edit route":"Selected item"} collapseLabel="Close inspector" icon={<X aria-hidden="true"/>} disabled={state.editorSaving||furnishingsBusy} onCollapse={()=>{
          if(state.editing||state.routeDraft||furnitureEditor.draft)panels.setCollapsed("inspector",true);
          else {runtime.select(null);selectFurniture(null);}
          canvasRegionRef.current?.focus();
        }}/>
        <PanelResizeHandle panel="inspector"/>
        <section ref={inspectorDetailsRef} tabIndex={-1} aria-label="Selected item details" className="min-h-0 flex-1 overflow-y-auto p-3"><SelectionDetails/></section>
      </aside> : null}
      {panels.collapsed.inspector && (state.selection || furnitureSelected || state.adjusting || (state.routeDraft&&!state.newRoute) || furnitureEditor.draft?.id) ? <div className={detailsPosition}><PanelRail side="right" label="Resume details" onExpand={()=>panels.toggle("inspector")}/></div> : null}

      <p aria-live="polite" className="sr-only">
        {state.announcement}
      </p>

    </div>
  );
}

// ---------------------------------------------------------------------------
// data
// ---------------------------------------------------------------------------

/**
 * Hydrate the persisted overlays once the package is known. A `NotPersistedError` is not a
 * failure: the endpoint does not exist yet, and the workspace says so instead of pretending.
 */
function useDataHydration(runtime: HouseRuntime) {
  const [placementResult, setPlacementResult] = useState<{ fingerprint: string; status: "ready" | "failed" } | null>(null);
  const modelId = useHouseStore((s) => s.modelId);
  const fingerprint = useHouseStore((s) => s.fingerprint);

  useEffect(() => {
    if (!modelId || !fingerprint) return;
    let cancelled = false;
    const store = runtime.store;
    const isCurrent = () => !cancelled
      && store.getState().modelId === modelId && store.getState().fingerprint === fingerprint;
    void loadHouseRoutes(runtime);

    // Labels and placements are independent. Start placements now so the HA stream and
    // equipment deep links do not wait for the labels request.
    void runtime.dataApi.listLabelPreferences(modelId).then((labelPreferences) => {
      if (isCurrent()) store.getState().hydrateLabelPreferences(labelPreferences);
    }).catch((err: unknown) => {
      if (isCurrent() && !(err instanceof NotPersistedError)) store.getState().setDataError(messageOf(err));
    });

    void (async () => {
      let equipmentListsComplete = true;
      try {
        const placements = await runtime.dataApi.listPlacements(modelId);
        if (isCurrent()) {
          store.getState().setPlacements(placements);
          setPlacementResult({ fingerprint, status: "ready" });
        }
      } catch (err) {
        equipmentListsComplete = false;
        if (isCurrent()) {
          setPlacementResult({ fingerprint, status: "failed" });
          if (!(err instanceof NotPersistedError)) store.getState().setDataError(messageOf(err));
        }
      }
      if (!isCurrent()) return;
      try {
        const options = await runtime.dataApi.listEquipmentPlacementOptions(modelId);
        if (isCurrent()) store.getState().setEquipmentPlacementOptions(options);
      } catch (err) {
        equipmentListsComplete = false;
        if (isCurrent() && !(err instanceof NotPersistedError))
          store.getState().setDataError(messageOf(err));
      }
      if (isCurrent()) store.getState().setRoomEquipmentLoad({
        fingerprint, status: equipmentListsComplete ? "ready" : "partial",
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [runtime, modelId, fingerprint]);
  return placementResult && placementResult.fingerprint === fingerprint ? placementResult.status : "loading";
}

/** Hydrate once per revision, then serialize each debounced batch of optimistic edits. */
function useColorPersistence(runtime: HouseRuntime): void {
  const [modelId, fingerprint] = useHouseStore(useShallow((s) => [s.modelId, s.fingerprint]));

  useEffect(() => {
    if (!modelId || !fingerprint) return;
    const model = { id: modelId, fingerprint };
    const store = runtime.store;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    let hydrated = false;
    let saving = false;
    let persisted: SurfaceAppearance = { overrides: {}, finishes: {} };
    const sessionWrites = new Map<string, ColorOverrideWrite>();
    const isCurrent = () => !cancelled
      && store.getState().modelId === modelId && store.getState().fingerprint === fingerprint;

    function schedule(): void {
      if (!isCurrent() || !hydrated || saving || store.getState().dirty.length === 0) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void flush(), COLOR_SAVE_DEBOUNCE_MS);
    }

    async function flush(): Promise<void> {
      timer = null;
      if (!isCurrent()) return;
      const s = store.getState();
      if (s.dirty.length === 0) return;
      const batch = new Map(s.dirty.slice(0, COLOR_SAVE_BATCH_LIMIT).map((edit) => [
        edit.surfaceId, { ...sessionWrites.get(edit.surfaceId), ...edit },
      ] as const));
      for (const [id, edit] of sessionWrites) {
        if (batch.size === COLOR_SAVE_BATCH_LIMIT) break;
        if (!batch.has(id)) batch.set(id, edit);
      }
      const writes = [...batch.values()].map(({ surfaceId, ...edit }) => ({
        ...edit,
        surfaceId,
        roomId: s.index?.surfaces.get(surfaceId)?.roomId ?? null,
      }));
      saving = true;
      s.setSaveState("saving");
      try {
        const next = await runtime.dataApi.saveColorOverrides(model.id, model.fingerprint, writes);
        if (!isCurrent()) return;
        if (next.sessionOnly) {
          for (const write of writes) sessionWrites.set(write.surfaceId, write);
        } else {
          persisted = next;
          for (const write of writes) sessionWrites.delete(write.surfaceId);
        }
        const base = applyAppearanceWrites(persisted, [...sessionWrites.values()]);
        s.hydrateAppearance(base, writes);
        s.setSaveState(sessionWrites.size > 0 ? "local" : "clean");
      } catch (err) {
        if (!isCurrent()) return;
        const base = applyAppearanceWrites(persisted, [...sessionWrites.values()]);
        s.hydrateAppearance(base, writes);
        s.setSaveState("error", messageOf(err));
      } finally {
        saving = false;
        schedule();
      }
    }

    const unsubscribe = store.subscribe((s) => s.dirty, schedule);

    void runtime.dataApi.listColorOverrides(modelId, fingerprint).then((appearance) => {
      if (!isCurrent()) return;
      persisted = appearance;
      store.getState().hydrateAppearance(appearance);
      if (appearance.sessionOnly) store.getState().setSaveState("local");
    }).catch((err: unknown) => {
      if (isCurrent()) store.getState().setSaveState("error", messageOf(err));
    }).finally(() => {
      hydrated = true;
      schedule();
    });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [runtime, modelId, fingerprint]);
}

/**
 * One `EventSource`, subscribed to the entities this model's placements actually link to — never
 * the whole registry. The stream endpoint may not exist yet; that degrades to "HA layer
 * unavailable" and never breaks the workspace.
 */
function useHaStream(runtime: HouseRuntime, { supply, extract }: VentilationFeedbackConfig): void {
  const bindings = useHouseStore(({ placements, illumination }) => {
    const entityIds = new Set<string>();
    const registryIds = new Set<string>();
    const add = (reference: HaEntityReference | undefined) => {
      if (reference?.registryId) registryIds.add(reference.registryId);
      else if (reference?.entityId) entityIds.add(reference.entityId);
    };
    for (const { entityId, linkedEntities } of placements) {
      for (const link of linkedEntities ?? []) add(link);
      add(placementEntityReference(entityId, linkedEntities));
    }
    if (illumination.outdoorLuxEntityId) {
      add({ entityId: illumination.outdoorLuxEntityId, registryId: illumination.outdoorLuxRegistryId });
    }
    if (illumination.weatherEntityId) {
      add({ entityId: illumination.weatherEntityId, registryId: illumination.weatherRegistryId });
    }
    return JSON.stringify([[...entityIds].sort(), [...registryIds].sort()]);
  });

  useEffect(() => {
    const [entityIds, registryIds] = JSON.parse(bindings) as [string[], string[]];
    const ventilationRegistryIds = [supply, extract].filter((id) => id !== null);
    if (entityIds.length === 0 && registryIds.length === 0 && ventilationRegistryIds.length === 0) return;
    const handle = connectHaSse({ entityIds, registryIds, ventilationRegistryIds });
    return () => handle.close();
  }, [bindings, runtime, supply, extract]);
}

/**
 * `?sel=` / `?floor=` / `?view=` / `?proj=`, via `history.replaceState`. A selection is not a
 * navigation step, so it never enters the back stack — but it does survive a reload, which is what
 * makes a selection shareable between the two household members.
 */
function useUrlSync(runtime: HouseRuntime, placementLoad: "loading" | "ready" | "failed"): void {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const phase = useHouseStore(s => s.phase);
  const routeCatalogLoad = useHouseStore(s => s.routeCatalogLoad);
  const hasIndex = useHouseStore(s => s.index !== null);
  const canvasUnavailable = useHouseStore(s => s.canvasUnavailable);
  const navigation = useMemo(() => houseUrlNavigation(runtime, {
    read: () => window.location.pathname === "/house" ? window.location.search : null,
    replace: search => window.history.replaceState(window.history.state, "", `/house${search}${window.location.hash}`),
    notify: (title, options) => toast({
      title, tone: options?.tone ?? "warning",
      action: options?.retry ? { label: "Retry", onClick: options.retry } : undefined,
    }),
  }), [runtime]);
  useEffect(() => runtime.store.subscribe(navigation.changed), [runtime, navigation]);
  useEffect(() => { void navigation.visit(placementLoad); },
    [navigation, pathname, search, phase, placementLoad, routeCatalogLoad, hasIndex, canvasUnavailable]);
}

/** Selection is never announced by colour alone; the polite live region says what happened. */
function useSelectionAnnouncement(runtime: HouseRuntime): void {
  const selection = useHouseStore((s) => s.selection);

  useEffect(() => {
    if (!selection) return;
    const s = runtime.store.getState();
    const index = s.index;
    if (!index) return;
    const text = describeSelection(s, selection);
    if (text) s.announce(text);
  }, [runtime, selection]);
}

function describeSelection(
  s: ReturnType<HouseRuntime["store"]["getState"]>,
  selection: Selection,
): string | null {
  const index = s.index;
  if (!index) return null;
  const floorName = (floorId: string | undefined) =>
    floorId ? (index.floors.get(floorId)?.name ?? floorId) : "";
  switch (selection.kind) {
    case "room": {
      const room = index.rooms.get(selection.id);
      if (!room) return null;
      const walls = (index.roomSurfaces.get(room.id) ?? []).filter(
        (id) => index.surfaces.get(id)?.kind === "wall",
      ).length;
      return [
        room.name,
        floorName(room.floorId),
        room.area !== undefined ? `${room.area.toFixed(2)} square metres` : null,
        `${walls} wall surfaces`,
      ]
        .filter(Boolean)
        .join(", ");
    }
    case "surface": {
      const surface = index.surfaces.get(selection.id);
      if (!surface) return null;
      const room = surface.roomId ? index.rooms.get(surface.roomId) : undefined;
      return [surface.kind, surface.role, room?.name].filter(Boolean).join(", ");
    }
    case "equipment": {
      const placement = s.placements.find((p) => p.id === selection.id);
      if (!placement) return null;
      const room = placement.roomId ? index.rooms.get(placement.roomId) : undefined;
      return [placement.name, room?.name, floorName(placement.floorId)].filter(Boolean).join(", ");
    }
    case "route": {
      const route = s.routes.find((r) => r.id === selection.id);
      return route ? `${route.name}, ${route.system}, confidence ${route.certainty}` : null;
    }
    case "floor":
      return index.floors.get(selection.id)?.name ?? null;
    case "building":
      return index.buildings.get(selection.id)?.name ?? null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// keyboard
// ---------------------------------------------------------------------------

function useShortcutHandlers(
  runtime: HouseRuntime,
  focusSearch: () => void,
  showHelp: () => void,
): ShortcutHandlers {
  return useMemo<ShortcutHandlers>(() => {
    const get = () => runtime.store.getState();
    return {
      isolateFloorByIndex(n) {
        const s = get();
        const floorId = floorIdByIndex(s.index?.floorOrder ?? [], n);
        if (!floorId) return;
        s.isolateFloor(floorId, "perspective");
        void runtime.camera?.frameFloor(floorId);
      },
      allFloors() {
        get().isolateFloor(null);
        get().applyOverview();
        void runtime.camera?.overview();
      },
      resetOverview() {
        get().applyOverview();
        void runtime.camera?.overview();
      },
      frameSelection() {
        void runtime.camera?.frameSelection();
      },
      escape() {
        const s = get();
        if (s.editorSaving) return;
        if (s.editing) {
          // Esc once on a clean draft cancels; on a dirty one it asks, and a second Esc discards.
          if (!s.editing.dirty || window.confirm("Discard this unsaved placement?")) s.cancelEdit();
          return;
        }
        if (s.routeDraft) {
          if (!window.confirm("Discard this unsaved route edit?")) return;
          s.cancelRouteDraft();
          return;
        }
        runtime.select(null);
      },
      toggleEdit() {
        const s = get();
        if (s.editorSaving) return;
        if (s.editing) {
          if (!s.editing.dirty || window.confirm("Discard the unsaved placement?")) s.cancelEdit();
          return;
        }
        // Silence here read as "E is broken". It is not: edit mode acts on one piece of
        // equipment, so it needs one selected — and equipment that has never been placed is
        // started from the "Not placed yet" list instead, since there is no marker to select.
        if (s.selection?.kind !== "equipment") {
          s.announce(
            s.placeable.length > 0
              ? "Select a placed piece of equipment to adjust it, or use “Not placed yet” in the property panel to place one."
              : "Select a piece of equipment first — E edits its placement, type, mount and direction.",
          );
          return;
        }
        const placement = s.placements.find((p) => p.id === s.selection?.id);
        if (!placement) {
          s.announce("That equipment has no placement to adjust yet.");
          return;
        }
        requestEditSwitch(runtime, () => runtime.store.getState().beginEdit({
          placementId: placement.id,
          equipmentId: placement.equipmentId,
          modelName: placement.modelName,
          modelId: placement.modelId,
          name: placement.name,
              category: placement.category,
              entityId: placement.entityId,
          physical: [...placement.position],
          rotationYDeg: placement.rotationYDeg,
          lightAim: placement.lightAim ?? null,
              solarPanel: placement.solarPanel ?? null,
              ledLengthM: placement.ledLengthM ?? null,
              detectionRangeM: placement.detectionRangeM ?? null,
              treeHeightM: placement.treeHeightM ?? null,
              equipmentSize: placement.equipmentSize ?? null,
          mount: placement.mount,
          floorId: placement.floorId,
          roomId: placement.roomId,
          surfaceId: placement.surfaceId,
          locationNote: placement.locationNote,
          photoId: placement.photoId,
          symbol: placement.symbol,
          dirty: false,
        }));
      },
      setTool(tool) {
        get().setTool(tool);
      },
      planView() {
        const s = get();
        const floorId = s.activeFloorId ?? s.index?.floorOrder[0] ?? null;
        if (!floorId) return;
        s.setViewMode("plan");
        s.setProjection("ortho");
        s.isolateFloor(floorId);
        s.setViewMode("plan");
        void runtime.camera?.planFor(floorId);
      },
      toggleSection() {
        const s = get();
        if (s.cut.enabled) {
          s.setCut({ enabled: false });
          if (s.viewMode === "section") s.setViewMode("overview");
          return;
        }
        const index = s.index;
        const range = index ? cutRange(index) : null;
        const floor = s.activeFloorId ? index?.floors.get(s.activeFloorId) : undefined;
        const y = floor ? floor.elevation + 1.2 : range ? (range.min + range.max) / 2 : 1.5;
        s.setCut({ enabled: true, y });
        s.setViewMode("section");
      },
      toggleExplode() {
        const s = get();
        if (s.explode.locked) return;
        s.setExplode({
          enabled: !s.explode.enabled,
          gap: s.explode.gap > 0 ? Math.min(s.explode.gap, MAX_EXPLODE_GAP) : 2.5,
        });
      },
      toggleRoof() {
        get().setRoofVisible(!get().roofVisible);
      },
      toggleCeilings() {
        get().setCeilingsVisible(!get().ceilingsVisible);
      },
      toggleEdges() {
        get().setEdgesVisible(!get().edgesVisible);
      },
      dollhouse() {
        get().applyDollhouse();
      },
      nudgeCut(delta) {
        get().nudgeCut(delta);
      },
      rotateSelection(delta) {
        const s = get();
        if (!s.editing) return;
        s.updateDraft({ rotationYDeg: s.editing.rotationYDeg + delta }, { coalesce: true });
      },
      orbit(azimuth, polar) {
        runtime.camera?.orbit(azimuth, polar);
      },
      truck(dx, dy) {
        runtime.camera?.truck(dx, dy);
      },
      dolly(delta) {
        runtime.camera?.dolly(delta);
      },
      focusSearch,
      showHelp,
    };
  }, [runtime, focusSearch, showHelp]);
}


/**
 * Who owns the left button, decided **before** the gesture starts.
 *
 * This is the fix for "the camera moves while I drag the marker". `camera-controls` binds its own
 * `pointerdown` on the canvas, and a gesture it has already captured keeps running even if
 * `enabled` is flipped mid-drag — so the old code, which disabled the controls inside the app's
 * own `pointerdown`, was always one handler too late. Deciding from the tool means the controls
 * are already off when the pointer goes down.
 *
 * Space is the escape hatch: held, the camera is on loan whatever the tool says, so no mode is a
 * dead end. It is released on blur too — a window that loses focus mid-hold must not keep the
 * camera stuck on.
 *
 * The flag itself is applied by `Rig`, as a prop on the controls: drei rebuilds the controls
 * instance when the default camera changes, so writing `enabled` onto a captured instance silently
 * disabled a dead object while the live one kept orbiting.
 */
function useToolCamera(runtime: HouseRuntime, acceptsKeys: boolean): void {
  const { editing, setCameraOverride, setTool } = useHouseStore(
    useShallow((s) => ({
      // A route draft aims with the pointer just like a placement does, so it takes the camera
      // off the left button on the same terms.
      editing: s.editing !== null || s.routeDraft !== null,
      setCameraOverride: s.setCameraOverride,
      setTool: s.setTool,
    })),
  );

  // Entering the placement editor switches to the place tool, and leaving it hands the camera
  // back. Without this, edit mode opened with the camera still on the left button and the first
  // drag spun the house.
  const previous = useRef<CanvasTool | null>(null);
  useEffect(() => {
    if (editing) {
      previous.current = runtime.store.getState().tool;
      setTool("place");
      return;
    }
    const restore = previous.current;
    previous.current = null;
    if (restore && restore !== "place") setTool(restore);
  }, [editing, setTool, runtime]);

  useEffect(() => {
    if (!acceptsKeys) {
      setCameraOverride(false);
      runtime.store.getState().setPanOverride(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (runtime.store.getState().immersiveMode) return;
      if (event.key === "Shift" && !isTypingTarget(event.target)) { runtime.store.getState().setPanOverride(!event.altKey); return; }
      if (event.key === "Alt" && event.shiftKey) { runtime.store.getState().setPanOverride(false); return; }
      if (event.code !== "Space" || event.repeat || event.defaultPrevented) return;
      if ((event.target as HTMLElement | null)?.closest('button, a[href], [role="tab"], [role="radio"], [role="switch"]')) return;
      if (isTypingTarget(event.target)) return;
      event.preventDefault();
      setCameraOverride(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Shift") { runtime.store.getState().setPanOverride(false); return; }
      if (event.key === "Alt" && event.shiftKey && !isTypingTarget(event.target)) { runtime.store.getState().setPanOverride(true); return; }
      if (event.code !== "Space") return;
      setCameraOverride(false);
    };
    const onBlur = () => { setCameraOverride(false); runtime.store.getState().setPanOverride(false); };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [setCameraOverride, runtime, acceptsKeys]);
}

/** `F6` cycles the landmark regions forwards, `Shift+F6` backwards. */
function useRegionCycling(
  rootRef: React.RefObject<HTMLElement | null>,
  regions: ReadonlyArray<React.RefObject<HTMLElement | null>>,
  enabled: boolean,
): void {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "F6") return;
      event.preventDefault();
      const elements = regions.map((r) => r.current)
        .filter((el): el is HTMLElement => Boolean(el?.getClientRects().length));
      if (elements.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const current = elements.findIndex((el) => el === active || el.contains(active));
      const delta = event.shiftKey ? -1 : 1;
      const start = current < 0 && event.shiftKey ? 0 : current;
      const next = elements[(start + delta + elements.length) % elements.length];
      if (!next) return;
      const focusable = next.tabIndex >= 0 ? next : next.querySelector<HTMLElement>(
        '[tabindex]:not([tabindex="-1"]), button:not([disabled]), input:not([disabled]), a[href]',
      );
      (focusable ?? next).focus();
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [rootRef, regions, enabled]);
}

// ---------------------------------------------------------------------------
// small pieces
// ---------------------------------------------------------------------------

function LoadProgress() {
  const phase = useHouseStore((s) => s.phase);
  const pct = useHouseStore(s => s.phase === "loading" && s.tier0AssetIds.length
    ? Math.round(100 * s.tier0AssetIds.filter(id => s.loadedAssetIds.includes(id) || s.failedAssetIds.includes(id)).length / s.tier0AssetIds.length)
    : 0);
  if (phase !== "idle" && phase !== "validating" && phase !== "loading") return null;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 bottom-0 p-3"
      role="status"
      aria-live="polite"
    >
      <div className="rounded-md border border-line bg-surface/85 text-ink shadow-pop backdrop-blur-sm px-3 py-2 text-xs">
        {phase === "validating" ? "Checking the model package…" : `Loading the house… ${pct}%`}
      </div>
    </div>
  );
}

/**
 * The canvas, subscribed to the one piece of store state it needs.
 *
 * A separate component so a background change re-renders *this* and not the whole workspace — the
 * tree, the toolbar and the inspector have nothing to do with it.
 */
function CanvasWithBackground() {
  const background = useHouseStore((s) => s.background);
  return <HouseCanvasLazy background={background} />;
}

/**
 * The 2D route editors. Both are bijections to and from the stored physical polyline, so which one
 * is open never changes what is saved.
 */

/**
 * Search → frame, as one orchestrated action so it cannot half-apply: isolate the floor, set the
 * selection, wait for the visibility resolver, fit the box, then announce.
 */
function PanelHeader({
  title,
  collapseLabel,
  icon,
  onCollapse,
  disabled = false,
}: {
  title: string;
  collapseLabel: string;
  icon: React.ReactNode;
  onCollapse: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex shrink-0 items-center justify-between border-b border-line px-2 py-1">
      <span className="text-xs font-medium text-ink-2">{title}</span>
      <IconButton label={collapseLabel} size="sm" icon={icon} onClick={onCollapse} disabled={disabled} />
    </div>
  );
}

/**
 * What a collapsed panel leaves behind: a rail narrow enough to be worth collapsing for, wide
 * enough to hold a real 32 px target. The label is on the button, so the only affordance is also
 * the accessible name.
 */
function PanelRail({
  side,
  label,
  onExpand,
}: {
  side: "left" | "right";
  label: string;
  onExpand: () => void;
}) {
  return (
    <div className="flex w-10 shrink-0 flex-col items-center rounded-lg border border-line bg-surface py-1">
      <IconButton
        label={label}
        size="sm"
        icon={
          side === "left" ? (
            <PanelLeftOpen aria-hidden="true" />
          ) : (
            <PanelRightOpen aria-hidden="true" />
          )
        }
        onClick={onExpand}
      />
    </div>
  );
}

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : "Something went wrong.";
