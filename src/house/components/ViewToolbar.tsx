"use client";
/**
 * View controls. Every button is a **store write**, never a direct scene mutation — which is why
 * the switches can never desynchronise from the scene: the resolver derives the scene from these
 * fields, in full, on every change.
 */
import { HouseBackgroundControl } from "@/features/settings/HouseBackgroundControl";
import {
  BetweenHorizontalEnd,
  Armchair,
  Box,
  BrickWall,
  Building2,
  Eye,
  Gauge,
  House,
  Layers3,
  Map,
  PanelBottom,
  PanelTop,
  PanelsTopLeft,
  Route,
  RotateCcw,
  ScanLine,
  StickyNote,
  Tags,
  EyeOff,
  Trees,
  type LucideIcon,
} from "lucide-react";
import { ALL_LAYERS, type LayerId, type WallMode } from "@/house/model/types";
import { displayNameForNode } from "@/house/model/labelPreferences";
import { ROUTE_KIND_LABEL, ROUTE_KIND_ORDER } from "@/house/model/propertyTree";
import { Button, Checkbox, Switch } from "@/ui";
import { resetRenderingPreferences } from "@/house/store/renderingPreferences";
import { useHouseRuntime, useHouseStore, useShallow } from "../hooks/useHouseStore";
import { DaylightControl } from "./DaylightControl";
import { DetailedLightControl } from "./DetailedLightControl";

const STANDALONE_LAYERS = ALL_LAYERS.filter((layer) => layer !== "routes");
type StandaloneLayer = Exclude<LayerId, "routes">;

const LAYER_LABELS: Record<StandaloneLayer, string> = {
  structure: "Structure (trusses, footings)",
  scanReferences: "Scan reference",
  yard: "Yard",
  outdoor: "Terrace and steps",
  equipment: "Equipment",
  trees: "Trees",
  furnishings: "Furniture",
  annotations: "Notes",
};

const LAYER_ICONS: Record<StandaloneLayer, LucideIcon> = {
  structure: Building2,
  scanReferences: ScanLine,
  yard: Trees,
  outdoor: Map,
  trees: Trees,
  equipment: Box,
  furnishings: Armchair,
  annotations: StickyNote,
};

export function ViewToolbar({ section }: { section: "layers" | "rendering" | "presets" }) {
  const runtime = useHouseRuntime();
  const state = useHouseStore(
    useShallow((s) => ({
      projection: s.projection,
      roofVisible: s.roofVisible,
      ceilingsVisible: s.ceilingsVisible,
      edgesVisible: s.edgesVisible,
      layers: s.layers,
      explodeGap: s.explode.gap,
      areaLabelsVisible: s.areaLabelsVisible,
      equipmentOcclusion: s.equipmentOcclusion,
    })),
  );
  const setRoofVisible = useHouseStore((s) => s.setRoofVisible);
  const setCeilingsVisible = useHouseStore((s) => s.setCeilingsVisible);
  const setEdgesVisible = useHouseStore((s) => s.setEdgesVisible);
  const setLayer = useHouseStore((s) => s.setLayer);
  const applyDollhouse = useHouseStore((s) => s.applyDollhouse);
  const applyOverview = useHouseStore((s) => s.applyOverview);
  const setProjection = useHouseStore((s) => s.setProjection);
  const setEquipmentOcclusion = useHouseStore((s) => s.setEquipmentOcclusion);
  const setAreaLabelsVisible = useHouseStore((s) => s.setAreaLabelsVisible);

  return (
    <div className={section === "rendering" ? "min-w-0 w-full" : "flex flex-wrap items-start gap-x-4 gap-y-2"}>
      {section === "presets" ? (
      <fieldset className="flex flex-col gap-1">
        <legend className="sr-only">
          Presets
        </legend>
        <div className="flex flex-wrap gap-1">
          <ToolbarButton
            onClick={() => {
              applyOverview();
              void runtime.camera?.overview();
            }}
          >
            <span className="inline-flex items-center gap-1">
              <RotateCcw aria-hidden="true" className="size-3.5" />
              Overview (R)
            </span>
          </ToolbarButton>
          <ToolbarButton onClick={applyDollhouse} title="Hide the roof and ceilings, then cut walls around the selected room">
            <span className="inline-flex items-center gap-1"><Eye aria-hidden="true" className="size-3.5" />Show inside (D)</span>
          </ToolbarButton>
          <ToolbarButton
            pressed={state.projection === "ortho"}
            onClick={() => setProjection(state.projection === "ortho" ? "perspective" : "ortho")}
          >
            <span className="inline-flex items-center gap-1">
              <PanelsTopLeft aria-hidden="true" className="size-3.5" />
              Orthographic
            </span>
          </ToolbarButton>
        </div>
      </fieldset>

      ) : null}
      {section === "layers" ? (
      <>
      <fieldset className="flex flex-col gap-1">
        <legend className="text-xs font-medium uppercase tracking-wide text-ink-3">
          Show
        </legend>
        <Toggle icon={House} checked={state.roofVisible} onChange={setRoofVisible} label="Roof (H)" />
        <Toggle icon={PanelTop} checked={state.ceilingsVisible} onChange={setCeilingsVisible} label="Ceilings (G)" />
        <Toggle icon={PanelsTopLeft} checked={state.edgesVisible} onChange={setEdgesVisible} label="Architectural edges (B)" />
        <Toggle icon={Tags} checked={state.areaLabelsVisible} onChange={setAreaLabelsVisible} label="Area labels" />
        {state.explodeGap > 0 ? (
          <p className="pl-6 text-[11px] text-ink-3">
            Edges are hidden on the structure assets while exploded — their overlay is one object
            per asset and cannot be split by floor.
          </p>
        ) : null}
      </fieldset>

      <fieldset className="flex flex-col gap-1">
        <legend className="text-xs font-medium uppercase tracking-wide text-ink-3">
          Layers
        </legend>
        <div className="grid grid-cols-1 gap-x-4 lg:grid-cols-2">
        <Toggle icon={EyeOff} checked={state.equipmentOcclusion} onChange={setEquipmentOcclusion} label="Hide occluded equipment" />
        {STANDALONE_LAYERS.map((layer) => (
          <Toggle
            key={layer}
            icon={LAYER_ICONS[layer]}
            checked={state.layers[layer]}
            onChange={(on) => setLayer(layer, on)}
            label={LAYER_LABELS[layer]}
          />
        ))}
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-1">
        <legend className="text-xs font-medium uppercase tracking-wide text-ink-3">
          Infrastructure
        </legend>
        <InfrastructureKindToggles />
      </fieldset>

      </>
      ) : null}
      {section === "rendering" ? <RenderingControls /> : null}
    </div>
  );
}

const ALWAYS_VISIBLE_ROUTE_KINDS = new Set(["pipe", "duct", "cable", "other"]);

function InfrastructureKindToggles() {
  const { routes, routesVisible, visibleRouteKinds, activeRoutesOnly, setInfrastructureVisible, setActiveRoutesOnly } = useHouseStore(
    useShallow((s) => ({
      routes: s.routes,
      routesVisible: s.layers.routes,
      visibleRouteKinds: s.visibleRouteKinds,
      activeRoutesOnly: s.activeRoutesOnly,
      setInfrastructureVisible: s.setInfrastructureVisible,
      setActiveRoutesOnly: s.setActiveRoutesOnly,
    })),
  );
  const toggleRouteKind = useHouseStore((s) => s.toggleRouteKind);
  const kinds = ROUTE_KIND_ORDER.filter(
    (kind) => ALWAYS_VISIBLE_ROUTE_KINDS.has(kind) || routes.some((route) => route.kind === kind),
  );
  const allChecked = routesVisible && kinds.every((kind) => visibleRouteKinds[kind]);
  const someChecked = routesVisible && kinds.some((kind) => visibleRouteKinds[kind]);
  return (
    <div className="grid grid-cols-1 gap-x-4 lg:grid-cols-2">
      <Checkbox
        checked={allChecked || (someChecked ? "indeterminate" : false)}
        onCheckedChange={(checked) => setInfrastructureVisible(checked === true)}
        label={<span className="font-semibold">Show all infrastructure</span>}
        className="lg:col-span-2"
      />
      <Switch
        checked={activeRoutesOnly}
        onCheckedChange={setActiveRoutesOnly}
        controlPosition="start"
        label="Active pipes and ducts only"
        compact
        className="text-xs lg:col-span-2"
      />
      {kinds.map((kind) => (
        <Switch
          key={kind}
          checked={routesVisible && visibleRouteKinds[kind]}
          onCheckedChange={() => toggleRouteKind(kind)}
          controlPosition="start"
          label={
            <span className="inline-flex items-center gap-1.5">
              <Route aria-hidden="true" className="size-3.5 text-ink-3" />
              {ROUTE_KIND_LABEL[kind]}
            </span>
          }
          compact
          className="text-xs"
        />
      ))}
    </div>
  );
}

/** One focused rendering task at a time; shared by the desktop tray and phone disclosure. */
export function RenderingControls({ section = "all" }: { section?: "all" | "lighting" | "appearance" | "advanced" }) {
  const runtime = useHouseRuntime();
  const { performanceMode, enhancedRendering, background } = useHouseStore(
    useShallow((s) => ({ performanceMode: s.performanceMode, enhancedRendering: s.enhancedRendering, background: s.background })),
  );
  const setPerformanceMode = useHouseStore((s) => s.setPerformanceMode);
  const setEnhancedRendering = useHouseStore((s) => s.setEnhancedRendering);
  const setBackground = useHouseStore((s) => s.setBackground);

  return (
    <div className="min-w-0">
      {section === "all" || section === "lighting" ? <div className="grid gap-3"><DetailedLightControl /><DaylightControl section="environment" /></div> : null}
      {section === "all" || section === "advanced" ? (
        <div className="grid gap-3">
          <div>
            <Toggle icon={BrickWall} checked={enhancedRendering} onChange={setEnhancedRendering} label="Enhanced rendering" />
            <p className="px-2 pt-1 text-xs text-ink-3">Surface finishes, fixture profiles and full detail when the camera stops. Turn off for the classic view.</p>
          </div>
          <Toggle icon={Gauge} checked={performanceMode} onChange={setPerformanceMode} label="Performance mode (pixel ratio 1)" />
          <DaylightControl section="quality" />
        </div>
      ) : null}
      {section === "all" || section === "appearance" ? <HouseBackgroundControl value={background} onPreview={setBackground} className="max-w-2xl" /> : null}
      {section === "all" || section === "advanced" ? (
      <div className="flex items-center justify-between gap-3 border-t border-line px-2 py-1">
        <p className="text-[10px] leading-4 text-ink-3">Rendering settings are remembered on this device.</p>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => resetRenderingPreferences(runtime.store)}
        >
          <RotateCcw aria-hidden="true" className="size-3.5" />
          Reset device settings
        </Button>
      </div>) : null}
    </div>
  );
}

const WALL_MODES: ReadonlyArray<{
  value: WallMode;
  label: string;
  description: string;
  icon: LucideIcon;
}> = [
  { value: "cut", label: "All cut", description: "Lower every wall", icon: BetweenHorizontalEnd },
  { value: "contextual", label: "Contextual", description: "Lower walls between the camera and the current focus", icon: Eye },
  { value: "up", label: "All up", description: "Raise every wall with the roof and ceilings hidden", icon: BrickWall },
  { value: "closed", label: "All up + roof/ceiling", description: "Show the complete building shell", icon: House },
];

/** Compact floor-by-building controls that stay on the model rather than in the bottom drawer. */
export function FloorControls({ inline = false }: { inline?: boolean }) {
  const runtime = useHouseRuntime();
  const { index, activeFloorId, isolateFloor, labelPreferences, wallMode, setWallMode } = useHouseStore(
    useShallow((s) => ({
      index: s.index,
      activeFloorId: s.activeFloorId,
      isolateFloor: s.isolateFloor,
      labelPreferences: s.labelPreferences,
      wallMode: s.wallMode,
      setWallMode: s.setWallMode,
    })),
  );
  if (!index) return null;

  const focusFloor = (floorId: string) => {
    isolateFloor(floorId, "perspective");
    void runtime.camera?.frameFloor(floorId);
  };

  return (
    <section
      aria-label="Floor focus"
      className={`${inline ? "relative my-2" : "absolute bottom-2 left-2 z-10 max-w-[calc(100%-1rem)]"} pointer-events-auto overflow-hidden rounded-lg border border-line bg-surface/95 shadow-pop backdrop-blur`}
    >
      <div className="flex items-end gap-1 overflow-x-auto p-1">
        <div className="flex flex-col items-center gap-0.5">
          <FloorIconButton
            label="All"
            icon={House}
            pressed={activeFloorId === null}
            onClick={() => {
              isolateFloor(null, "perspective");
              void runtime.camera?.overview();
            }}
          />
          <span className="max-w-16 truncate px-0.5 text-[9px] font-medium uppercase tracking-wide text-ink-3">
            Property
          </span>
        </div>
        {[...index.buildings.values()].map((building) => {
          const buildingName = displayNameForNode(building.id, building.name, labelPreferences);
          return (
            <div
              key={building.id}
              role="group"
              aria-label={buildingName}
              className="flex shrink-0 flex-col items-center gap-0.5"
            >
            <div className="flex flex-col gap-0.5 rounded-md bg-surface-2 p-0.5">
              {(index.floorsByBuilding.get(building.id) ?? [])
                .slice()
                .sort((a, b) => b.elevation - a.elevation)
                .map((floor, floorIndex, floors) => {
                  const floorName = displayNameForNode(floor.id, floor.name, labelPreferences);
                  return (
                    <FloorIconButton
                      key={floor.id}
                      label={floorName}
                      icon={
                        floors.length === 1
                          ? Layers3
                          : floorIndex === 0
                            ? PanelTop
                            : floorIndex === floors.length - 1
                              ? PanelBottom
                              : Layers3
                      }
                      pressed={activeFloorId === floor.id}
                      title={`Focus ${floorName} in 3D; other buildings and supporting floors remain visible`}
                      onClick={() => focusFloor(floor.id)}
                    />
                  );
                })}
            </div>
            <span
              className="max-w-16 truncate px-0.5 text-[9px] font-medium uppercase tracking-wide text-ink-3"
              title={buildingName}
            >
              {buildingName}
            </span>
            </div>
          );
        })}
      </div>
      <fieldset className="flex items-center gap-1 border-t border-line bg-surface-2/80 px-1 py-1">
        <legend className="sr-only">Wall display</legend>
        <span aria-hidden="true" className="px-1 text-[9px] font-semibold uppercase tracking-wide text-ink-3">Walls</span>
        <div role="radiogroup" aria-label="Wall display" className="flex items-center gap-0.5 rounded-md border border-line bg-surface p-0.5">
          {WALL_MODES.map((mode) => (
            <button
              key={mode.value}
              type="button"
              role="radio"
              aria-checked={wallMode === mode.value}
              aria-label={mode.label}
              title={`${mode.label}: ${mode.description}`}
              onClick={() => {
                setWallMode(mode.value);
                if (mode.value === "closed") void runtime.camera?.overview();
              }}
              className={`inline-flex size-11 items-center justify-center rounded-sm border border-transparent transition-colors md:size-8 [&_svg]:size-4 ${
                wallMode === mode.value
                  ? "border-accent bg-accent-soft text-accent-text"
                  : "text-ink-2 hover:bg-surface-3 hover:text-ink"
              }`}
            >
              <mode.icon aria-hidden="true" />
            </button>
          ))}
        </div>
      </fieldset>
    </section>
  );
}

function FloorIconButton({
  label,
  icon: Icon,
  onClick,
  pressed,
  title,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  pressed?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      onClick={onClick}
      className={`inline-flex size-11 shrink-0 items-center justify-center rounded-md border transition-colors md:size-8 [&_svg]:size-4 ${
        pressed
          ? "border-accent bg-accent-soft text-accent-text"
          : "border-line bg-surface text-ink hover:bg-surface-3"
      }`}
    >
      <Icon aria-hidden="true" />
    </button>
  );
}

export function ToolbarButton({
  children,
  onClick,
  pressed,
  disabled,
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={pressed}
      className={`min-h-8 rounded-md border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        pressed
          ? "border-accent bg-accent-soft text-accent-text"
          : "border-line bg-surface text-ink hover:bg-surface-3"
      }`}
    >
      {children}
    </button>
  );
}

function Toggle({
  icon: Icon,
  checked,
  onChange,
  label,
}: {
  icon: LucideIcon;
  checked: boolean;
  onChange: (on: boolean) => void;
  label: string;
}) {
  return (
    <Switch
      checked={checked}
      onCheckedChange={onChange}
      controlPosition="start"
      label={
        <span className="inline-flex items-center gap-1.5">
          <Icon aria-hidden="true" className="size-3.5 text-ink-3" />
          {label}
        </span>
      }
      compact
      className="text-xs"
    />
  );
}
