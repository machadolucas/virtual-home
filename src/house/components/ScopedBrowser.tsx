"use client";

import { useMemo, useState, type RefObject } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Armchair, Box, ChevronRight, Focus, House, Layers, MapPin, Plus, Route, Trees } from "lucide-react";
import { Button, Input } from "@/ui";
import { buildPropertyTree, type PropertyTreeNode } from "../model/propertyTree";
import type { ManifestIndex } from "../model/manifestIndex";
import { useHouseRuntime, useHouseStore, useShallow } from "../hooks/useHouseStore";
import { useFurnishings } from "./furnishings/FurnishingsProvider";
import { useFurnitureEditor } from "./furnishings/FurnitureEditorContext";
import { FurnitureInspector } from "./furnishings/FurnitureInspector";
import { PlaceableList } from "./edit/PlaceableList";
import { PlacementEditor } from "./edit/PlacementEditor";
import { requestEditSwitch } from "./edit/confirmSwitch";
import { NewEquipmentForm } from "./edit/NewEquipmentForm";
import { NewTreeForm } from "./edit/NewTreeForm";
import { RouteCreateControl } from "./routeEditor/RouteCreateControl";
import { RouteEditors } from "./routeEditor/RouteEditors";
import { EndpointPanel } from "./routeEditor/EndpointPanel";
import { NewAnnotation } from "./NewAnnotation";

type Category = "places" | "equipment" | "furniture" | "infrastructure" | "trees";
const categories = [{id:"places",label:"Rooms",icon:House},{id:"equipment",label:"Equipment",icon:Box},{id:"furniture",label:"Furniture",icon:Armchair},{id:"infrastructure",label:"Infrastructure",icon:Route},{id:"trees",label:"Trees",icon:Trees}] as const;
type AddKind = "equipment" | "furniture" | "infrastructure" | "endpoint" | "tree" | "note";

const isPlace = (node: PropertyTreeNode) =>
  node.kind === "building" || node.kind === "floor" || node.kind === "room" || node.kind === "outside";
const normalize = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

function propertyRows(nodes: Map<string, PropertyTreeNode>, index: ManifestIndex | null) {
  return [...nodes.values()].map((node) => {
    const ancestors: PropertyTreeNode[] = [];
    // Equipment and furniture live in floor-level tree groups, with a separate room assignment.
    const assignedRoom = node.roomId ? nodes.get(`room:${node.roomId}`) : undefined;
    const room = assignedRoom?.floorId === node.floorId ? assignedRoom : undefined;
    let parent = room ?? (node.parent ? nodes.get(node.parent) : undefined);
    while (parent) {
      ancestors.unshift(parent);
      parent = parent.parent ? nodes.get(parent.parent) : undefined;
    }
    const places = ancestors.filter(isPlace);
    const labels = [...ancestors, node].flatMap((entry) => {
      const location = entry.selection?.kind === "room" ? index?.rooms.get(entry.selection.id)
        : entry.selection?.kind === "floor" ? index?.floors.get(entry.selection.id) : undefined;
      return [entry.label, entry.secondary, location?.name, location?.nameFi];
    });
    return {
      node,
      places,
      searchText: normalize(labels.filter(Boolean).join(" ")),
      location: places.map((place) => place.label).join(" · "),
    };
  });
}

function matchesCategory(node: PropertyTreeNode, category: Category) {
  switch (category) {
    case "places": return isPlace(node) || node.kind === "surface" || node.kind === "element";
    case "equipment": return node.kind === "equipment" && !node.tree;
    case "furniture": return node.kind === "furnishing";
    case "infrastructure": return node.kind === "route";
    case "trees": return node.kind === "equipment" && node.tree;
  }
}

/** Browsing never starts an edit or moves the camera; those are explicit row actions. */
export function ScopedBrowser({ searchRef, onInspect }: { searchRef?: RefObject<HTMLInputElement | null>; onInspect?:()=>void }) {
  const runtime = useHouseRuntime();
  const searchParams = useSearchParams();
  const state = useHouseStore(useShallow(s=>({index:s.index,placements:s.placements,routes:s.routes,labels:s.labelPreferences,selection:s.selection,editing:s.editing,routeDraft:s.routeDraft,routeNew:s.routeDraftIsNew})));
  const furniture = useFurnishings();
  const editor = useFurnitureEditor();
  const [scope,setScope] = useState<string|null>(()=>searchParams.get("scope")==="trees"?"outside":null);
  const [category,setCategory] = useState<Category>(()=>searchParams.get("scope")==="trees"?"trees":"places");
  const [query,setQuery] = useState("");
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
  const needle = normalize(query.trim());
  const rows = useMemo(() => {
    const seen = new Set<string>();
    return entries.filter(({ node, places, searchText }) => {
      if (needle) {
        if (node.kind === "section" || node.kind === "route-group" || !searchText.includes(needle)) return false;
      } else {
        if (!matchesCategory(node, category) || (current && !places.includes(current))) return false;
        if (category === "places" && places.at(-1) !== current) return false;
      }
      const key = node.selection ? `${node.selection.kind}:${node.selection.id}` : node.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [entries, needle, current, category]);
  const inspect=(node:PropertyTreeNode)=>{void requestEditSwitch(runtime,()=>{furniture.select(null);if(node.furnishingId)furniture.select(node.furnishingId);else runtime.select(node.selection);onInspect?.();});};
  const browse=(node:PropertyTreeNode)=>{setScope(node.id);setQuery("");if(node.kind==="outside")setCategory("trees");};
  const creatingPlacement=!!state.editing&&!state.editing.placementId;
  const creatingFurniture=editor.catalogOpen||!!editor.draft&&!editor.draft.id;
  const creatingRoute=!!state.routeDraft&&state.routeNew;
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
      {add==="infrastructure" ? <RouteCreateControl /> : add==="endpoint" ? <EndpointPanel /> : add==="note" ? <NewAnnotation /> : null}
    </div>
    <div hidden={activeCreation||!!add} className="min-h-0">
      <nav aria-label="House location" className="mb-2 flex flex-wrap items-center gap-1 text-xs"><button className="min-h-8 text-accent-text" onClick={()=>setScope(null)}>Property</button>{crumbs.map(n=><span className="flex items-center gap-1" key={n.id}><ChevronRight className="size-3"/><button className="min-h-8 max-w-36 truncate" onClick={()=>setScope(n.id)}>{n.label}</button></span>)}</nav>
      <Input ref={searchRef} type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search the whole property…" aria-label="Search the property" />
      <div aria-label="Browse category" className="my-2 flex flex-wrap gap-1">{categories.map(c=><button key={c.id} aria-pressed={category===c.id} className={`inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs ${category===c.id?"bg-accent-soft text-accent-text":"bg-surface-2 text-ink-2"}`} onClick={()=>{setCategory(c.id);setQuery("");}}><c.icon className="size-3.5"/>{c.label}</button>)}</div>
      {furniture.error ? <div role="alert" className="mb-2 flex items-center gap-2 rounded-md border border-line bg-surface-2 p-2 text-xs text-overdue"><span className="min-w-0 flex-1">{furniture.error}. Furniture is missing from this list and the model until it loads.</span><Button size="sm" variant="secondary" onClick={furniture.retry}>Retry</Button></div> : null}
      <p className="mb-1 text-[11px] text-ink-3">{rows.length} {needle ? "matches across the property" : "items"}</p>
      <ul className="flex flex-col gap-1" aria-label="House items">
        {rows.map(({ node, location }) => {
          const outside = node.kind === "outside";
          const selected = node.furnishingId
            ? furniture.selectedId === node.furnishingId
            : node.selection && state.selection?.kind === node.selection.kind && state.selection.id === node.selection.id;
          const Icon = node.kind === "furnishing" ? Armchair : node.kind === "route" ? Route
            : node.kind === "equipment" ? Box : node.kind === "room" ? House : Layers;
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
                  <span className="block truncate text-[11px] text-ink-3">{needle && location ? location : node.secondary ?? node.kind}</span>
                </span>
                {outside && <ChevronRight className="size-4 shrink-0" />}
              </button>
              {node.selection && <button aria-label={`Frame ${node.label}`} title="Frame in model" className="min-h-11 min-w-11 text-ink-3 md:min-h-8 md:min-w-8" onClick={() => void requestEditSwitch(runtime, () => { furniture.select(null); runtime.select(node.selection, { frame:true }); onInspect?.(); })}><Focus className="mx-auto size-4" /></button>}
              {isPlace(node) && !outside && <button aria-label={`Browse ${node.label}`} className="min-h-11 min-w-11 md:min-h-8 md:min-w-8" onClick={() => browse(node)}><ChevronRight className="mx-auto size-4" /></button>}
            </li>
          );
        })}
      </ul>
      {!rows.length?<div className="py-4 text-sm text-ink-3"><MapPin className="mb-2 size-5"/>{needle?"No matching items. Try another name or location.":"Nothing here yet. Use Add to record an item."}</div>:null}
      {category==="equipment" || needle ? <PlaceableList search={query.trim() || undefined} /> : null}
      {category==="infrastructure" ? <EndpointPanel /> : null}
    </div>
  </div>;
}
