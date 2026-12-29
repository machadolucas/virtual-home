"use client";

import { useMemo, useRef, useState, type RefObject } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Armchair, Box, ChevronRight, Focus, House, Layers, MapPin, Plus, Route, Trees } from "lucide-react";
import { Button, Input } from "@/ui";
import { buildPropertyTree, type PropertyTreeNode } from "../model/propertyTree";
import { SYMBOL_LABEL } from "../model/placementSymbols";
import {
  isPlace, placeableRows, propertyRows, propertyTerms, visibleEndpointRows, visiblePlaceableRows, visiblePropertyRows, type BrowseCategory,
} from "../model/propertySearch";
import { useHouseRuntime, useHouseStore, useShallow } from "../hooks/useHouseStore";
import { useFurnishings } from "./furnishings/FurnishingsProvider";
import { useFurnitureEditor } from "./furnishings/FurnitureEditorContext";
import { FurnitureInspector } from "./furnishings/FurnitureInspector";
import { PlaceableList } from "./edit/PlaceableList";
import { PlacementEditor } from "./edit/PlacementEditor";
import { requestEditSwitch } from "./edit/confirmSwitch";
import { frameBrowserRoute } from "./routeFrame";
import { framePlacedEquipment } from "./equipmentFrame";
import { NewEquipmentForm } from "./edit/NewEquipmentForm";
import { NewTreeForm } from "./edit/NewTreeForm";
import { RouteCreateControl } from "./routeEditor/RouteCreateControl";
import { RouteEditors } from "./routeEditor/RouteEditors";
import { EndpointPanel } from "./routeEditor/EndpointPanel";
import { EndpointResults } from "./routeEditor/EndpointResults";
import { useEndpoints } from "./routeEditor/useEndpoints";
import { loadHouseRoutes } from "../store/infraCatalog";
import { NewAnnotation } from "./NewAnnotation";
import { HouseDocumentsLink, useHouseDocumentsOrigin } from "./HouseDocumentsLink";

const categories = [{id:"places",label:"Rooms",icon:House},{id:"equipment",label:"Equipment",icon:Box},{id:"furniture",label:"Furniture",icon:Armchair},{id:"infrastructure",label:"Infrastructure",icon:Route},{id:"trees",label:"Trees",icon:Trees}] as const;
type AddKind = "equipment" | "furniture" | "infrastructure" | "endpoint" | "tree" | "note";

/** Browsing never starts an edit or moves the camera; those are explicit row actions. */
export function ScopedBrowser({ searchRef, onInspect }: { searchRef?: RefObject<HTMLInputElement | null>; onInspect?:()=>void }) {
  const runtime = useHouseRuntime();
  const searchParams = useSearchParams();
  const state = useHouseStore(useShallow(s => ({
    index: s.index, placements: s.placements, placeable: s.placeable, roomAssignments: s.roomAssignments,
    equipmentStatus: s.roomEquipmentLoad && s.roomEquipmentLoad.fingerprint === s.fingerprint
      ? s.roomEquipmentLoad.status : null,
    routeStatus: s.routeCatalogLoad && s.routeCatalogLoad.modelId === s.modelId && s.routeCatalogLoad.fingerprint === s.fingerprint
      ? s.routeCatalogLoad.status : null,
    routes: s.routes, labels: s.labelPreferences, selection: s.selection,
    creatingPlacement: !!s.editing && !s.editing.placementId,
    creatingRoute: !!s.routeDraft && s.routeDraftIsNew,
  })));
  const furniture = useFurnishings();
  const editor = useFurnitureEditor();
  const catalog = useEndpoints();
  const returnCategory = useHouseDocumentsOrigin();
  const outsideEntry = searchParams.get("scope") === "trees" && !returnCategory;
  const [chosenScope, setScope] = useState<string | null>();
  const scope = chosenScope === undefined ? (outsideEntry ? "outside" : null) : chosenScope;
  const [chosenCategory, setCategory] = useState<BrowseCategory>();
  const category = chosenCategory ?? returnCategory ?? (outsideEntry ? "trees" : "places");
  const [query,setQuery] = useState("");
  const [searchCategory,setSearchCategory] = useState<BrowseCategory | null>(null);
  const localSearchRef = useRef<HTMLInputElement>(null);
  const inputRef = searchRef ?? localSearchRef;
  const resultStatus = useRef<HTMLParagraphElement>(null);
  function changeQuery(value: string) {
    setQuery(value);
    if (!value.trim()) setSearchCategory(null);
  }
  const [add,setAdd] = useState<AddKind|null>(null);
  const [menu,setMenu] = useState(false);
  const nodes = useMemo(()=>{
    const result = state.index ? buildPropertyTree({index:state.index,placements:state.placements,routes:state.routes,furnishings:furniture.items,labelPreferences:state.labels}) : new Map<string,PropertyTreeNode>();
    // Outside remains a useful empty destination before the first garden object is recorded.
    if(state.index && !result.has("outside")) result.set("outside",{id:"outside",label:"Outside",depth:0,kind:"outside",selection:null,children:[],parent:null});
    return result;
  },[state.index,state.placements,state.routes,furniture.items,state.labels]);
  const entries = useMemo(() => propertyRows(nodes, state.index), [nodes, state.index]);
  const current = scope ? nodes.get(scope) : undefined;
  const crumbs = current ? [...(entries.find((entry) => entry.node === current)?.places ?? []), current] : [];
  const terms = useMemo(() => propertyTerms(query), [query]);
  const searching = terms.length > 0;
  const activeCategory = searching ? searchCategory : category;
  const rows = useMemo(() => visiblePropertyRows(entries, current, activeCategory, terms), [entries, current, activeCategory, terms]);
  const includesEquipment = activeCategory === null || activeCategory === "equipment";
  const unplaced = useMemo(() => state.equipmentStatus ? placeableRows(
    state.placeable, state.equipmentStatus === "ready" ? state.roomAssignments : [], entries,
  ) : [], [state.placeable, state.roomAssignments, state.equipmentStatus, entries]);
  const unplacedMatches = useMemo(() => includesEquipment ? visiblePlaceableRows(unplaced, current, terms) : [],
    [includesEquipment, unplaced, current, terms]);
  const equipmentIncomplete = (includesEquipment || activeCategory === "trees") && state.equipmentStatus !== "ready";
  const includesInfrastructure = activeCategory === "infrastructure" || (searching && activeCategory === null);
  const endpointMatches = useMemo(() => includesInfrastructure ? visibleEndpointRows(catalog.endpoints, entries, current, terms) : [],
    [includesInfrastructure, catalog.endpoints, entries, current, terms]);
  const endpointsIncomplete = includesInfrastructure && (catalog.loading || !!catalog.loadError);
  const routesIncomplete = includesInfrastructure && state.routeStatus !== "ready";
  const includesFurniture = activeCategory === null || activeCategory === "furniture";
  const furnitureIncomplete = includesFurniture && (furniture.loading || !!furniture.error);
  const incomplete = !state.index || routesIncomplete || endpointsIncomplete || equipmentIncomplete || furnitureIncomplete;
  const count = rows.length + unplacedMatches.length + endpointMatches.length;
  const noun = searching ? (count === 1 ? "match" : "matches") : (count === 1 ? "item" : "items");
  const inspect=(node:PropertyTreeNode)=>{void requestEditSwitch(runtime,()=>{furniture.select(null);if(node.furnishingId)furniture.select(node.furnishingId);else runtime.select(node.selection);onInspect?.();});};
  function frame({ selection }: PropertyTreeNode) {
    if (!selection) return;
    if (selection.kind === "equipment") {
      void framePlacedEquipment(runtime, selection.id, { beforeSelect: () => furniture.select(null), onInspect });
      return;
    }
    if (selection.kind === "route") {
      void frameBrowserRoute(runtime, selection.id, () => furniture.select(null), onInspect);
      return;
    }
    void requestEditSwitch(runtime, () => {
      furniture.select(null);
      runtime.select(selection, { frame: true });
      onInspect?.();
    });
  }
  const browse=(node:PropertyTreeNode)=>{setScope(node.id);changeQuery("");if(node.kind==="outside")setCategory("trees");};
  const { creatingPlacement, creatingRoute } = state;
  const creatingFurniture=editor.catalogOpen||!!editor.draft&&!editor.draft.id;
  const activeCreation=creatingPlacement||creatingFurniture||creatingRoute;
  const begin=(kind:AddKind)=>{setMenu(false);requestEditSwitch(runtime,()=>{if(current?.selection)runtime.select(current.selection);setAdd(kind==="furniture"?null:kind);if(kind==="furniture")editor.setCatalogOpen(true);});};
  return <div className="flex min-h-0 flex-1 flex-col gap-3">
    <div className="flex items-center justify-between gap-2"><h2 className="text-sm font-semibold">Browse house</h2><Button size="sm" icon={<Plus />} onClick={()=>setMenu(!menu)} aria-expanded={menu}>Add</Button></div>
    {menu ? <div aria-label="Add to house" className="grid grid-cols-2 gap-1 rounded-md border border-line bg-surface-2 p-1">{([{id:"equipment",label:"Equipment"},{id:"furniture",label:"Furniture"},{id:"tree",label:"Tree"},{id:"infrastructure",label:"Pipe, duct or cable"},{id:"endpoint",label:"Inlet or endpoint"},{id:"note",label:"Note or measurement"}] as const).map(item=><Button key={item.id} size="sm" variant="ghost" onClick={()=>begin(item.id)}>{item.label}</Button>)}</div>:null}
    <div hidden={!activeCreation}>
      {creatingPlacement ? <PlacementEditor /> : creatingFurniture ? <FurnitureInspector /> : creatingRoute ? <><RouteEditors /><RouteCreateControl /></> : null}
    </div>
    <div hidden={activeCreation||!add}>
      {add ? <Button variant="ghost" size="sm" icon={<ArrowLeft />} onClick={()=>{setAdd(null);editor.setCatalogOpen(false);}}>Back to browse</Button> : null}
      <div data-unsaved hidden={add!=="tree"}>{add==="tree" ? <NewTreeForm runtime={runtime} onCancelled={()=>setAdd(null)} onStarted={()=>setAdd(null)} /> : null}</div>
      <div data-unsaved hidden={add!=="equipment"}>{add==="equipment" ? <><NewEquipmentForm runtime={runtime} onCancelled={()=>setAdd(null)} onStarted={()=>setAdd(null)}/><PlaceableList /></> : null}</div>
      {add==="infrastructure" ? <RouteCreateControl /> : add==="endpoint" ? <EndpointPanel initiallyOpen /> : add==="note" ? <NewAnnotation /> : null}
    </div>
    <div hidden={activeCreation||!!add} className="min-h-0">
      <nav aria-label="House location" className="mb-2 flex flex-wrap items-center gap-1 text-xs"><button className="min-h-8 text-accent-text" onClick={()=>{setScope(null);changeQuery("");}}>Property</button>{crumbs.map(n=><span className="flex items-center gap-1" key={n.id}><ChevronRight className="size-3"/><button className="min-h-8 max-w-36 truncate" onClick={()=>{setScope(n.id);changeQuery("");}}>{n.label}</button></span>)}</nav>
      {!scope && !searching && <HouseDocumentsLink category={category} />}
      <div className="flex items-center gap-1">
        <Input ref={inputRef} className="min-w-0 flex-1" type="search" value={query} onChange={e=>changeQuery(e.target.value)}
          placeholder="Search the property…" aria-label="Search the property" />
        {searching && <Button size="sm" variant="ghost" aria-label="Clear property search"
          onClick={()=>{changeQuery("");inputRef.current?.focus();}}>Clear</Button>}
      </div>
      <div role="group" aria-label="Browse category" className="my-2 flex flex-wrap gap-1">
        {(searching ? [{id:null,label:"All",icon:null}, ...categories] : categories).map(c => (
          <button key={c.id ?? "all"} aria-pressed={activeCategory === c.id}
            className={`inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs ${activeCategory === c.id ? "bg-accent-soft text-accent-text" : "bg-surface-2 text-ink-2"}`}
            onClick={()=>{if (searching) setSearchCategory(c.id); else if (c.id) setCategory(c.id);}}>
            {c.icon && <c.icon className="size-3.5" />}{c.label}
          </button>
        ))}
      </div>
      {furniture.error ? <div role="alert" className="mb-2 flex items-center gap-2 rounded-md border border-line bg-surface-2 p-2 text-xs text-overdue"><span className="min-w-0 flex-1">{furniture.error}. Furniture is missing from this list and the model until it loads.</span><Button size="sm" variant="secondary" onClick={furniture.retry}>Retry</Button></div> : null}
      {routesIncomplete && state.routeStatus === "error" && (
        <div role="alert" className="mb-2 flex items-center gap-2 text-xs text-ink-2">
          Infrastructure routes could not be loaded.
          <Button size="sm" variant="secondary" onClick={() => {
            resultStatus.current?.focus({ preventScroll: true });
            void loadHouseRoutes(runtime, true);
          }}>Retry runs</Button>
        </div>
      )}
      <p ref={resultStatus} role="status" tabIndex={-1} className="mb-1 text-[11px] text-ink-3">
        {incomplete && count === 0 ? "Results incomplete" : `${count} ${noun}${incomplete ? " so far" : searching ? " across the property" : ""}`}
        {!state.index && " · Loading house…"}
        {routesIncomplete && state.routeStatus !== "error" && " · Loading routes…"}
        {includesFurniture && furniture.loading && !furniture.error && " · Loading furniture…"}
        {equipmentIncomplete && (state.equipmentStatus === "partial" ? " · Some equipment could not be loaded" : " · Loading equipment…")}
      </p>
      {unplacedMatches.length > 0 && <PlaceableList items={unplacedMatches} searching={searching} />}
      <ul className="flex flex-col gap-1" aria-label="House items">
        {rows.map(({ node, location }) => {
          const outside = node.kind === "outside";
          const selected = node.furnishingId
            ? furniture.selectedId === node.furnishingId
            : node.selection && state.selection?.kind === node.selection.kind && state.selection.id === node.selection.id;
          const Icon = node.kind === "furnishing" ? Armchair : node.kind === "route" ? Route
            : node.kind === "equipment" ? Box : node.kind === "room" ? House : Layers;
          const hint = node.kind === "route" ? node.secondary
            : [node.symbol && SYMBOL_LABEL[node.symbol], searching && location ? location : node.secondary ?? node.kind]
              .filter(Boolean).join(" · ");
          return (
            <li key={node.id} className={`flex items-center rounded-md ${selected ? "bg-accent-soft" : "hover:bg-surface-2"}`}>
              <button
                onClick={() => outside ? browse(node) : inspect(node)}
                aria-label={outside ? `Browse ${node.label}` : undefined}
                aria-pressed={outside ? undefined : !!selected}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-2 text-left"
              >
                <Icon className="size-4 shrink-0 text-ink-3" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{node.label}</span>
                  <span title={hint} className="line-clamp-2 text-[11px] text-ink-3 [overflow-wrap:anywhere]">{hint}</span>
                </span>
                {outside && <ChevronRight className="size-4 shrink-0" />}
              </button>
              {node.selection && (
                <button aria-label={[`Frame ${node.label}`, node.routePlaces?.size, node.routePlaces?.reference].filter(Boolean).join(" · ")}
                  title="Frame in model" className="min-h-11 min-w-11 text-ink-3 md:min-h-8 md:min-w-8"
                  onClick={() => frame(node)}>
                  <Focus className="mx-auto size-4" />
                </button>
              )}
              {isPlace(node) && !outside && <button aria-label={`Browse ${node.label}`} className="min-h-11 min-w-11 md:min-h-8 md:min-w-8" onClick={() => browse(node)}><ChevronRight className="mx-auto size-4" /></button>}
            </li>
          );
        })}
      </ul>
      {!count && !incomplete?<div className="py-4 text-sm text-ink-3"><MapPin className="mb-2 size-5"/>{searching?"No matching items. Try another name or location.":"Nothing here yet. Use Add to record an item."}</div>:null}
      {includesInfrastructure && (endpointMatches.length > 0 || !searching || endpointsIncomplete) && (
        <section aria-label="Inlets, outlets and shutoffs" className="space-y-2 border-t border-line pt-3">
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <h3 className="text-xs font-medium text-ink-2">Inlets, outlets and shutoffs</h3>
            {!searching && <Button size="sm" variant="ghost" onClick={() => begin("endpoint")}>Add or manage endpoints</Button>}
          </div>
          {catalog.loading && <p role="status" className="text-xs text-ink-3">Loading endpoints…</p>}
          {catalog.loadError && <div role="alert" className="flex items-center gap-2 text-xs text-ink-2">
            {catalog.loadError}<Button size="sm" variant="secondary" onClick={catalog.retry}>Retry endpoints</Button>
          </div>}
          {endpointMatches.length > 0 ? <EndpointResults rows={endpointMatches} routes={state.routeStatus === "ready" ? state.routes : undefined} onInspect={onInspect} />
            : !endpointsIncomplete && !searching && <p className="text-xs text-ink-3">No endpoints recorded in this scope.</p>}
        </section>
      )}
    </div>
  </div>;
}
