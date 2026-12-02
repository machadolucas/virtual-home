"use client";
import { useEffect, useRef, useState, type RefObject } from "react";
import { ListTree, SlidersHorizontal, Info } from "lucide-react";
import { Button, Sheet } from "@/ui";
import { FullscreenButton } from "@/ui/FullscreenSurface";
import { RecordActivityProvider, useRecordActivity } from "@/features/records/RecordActivity";
import { useHouseRuntime, useHouseStore, useShallow } from "../../hooks/useHouseStore";
import { FloorControls } from "../ViewToolbar";
import { HouseCanvasLazy } from "../HouseCanvasLazy";
import { HouseCanvasBoundary } from "../HouseErrorBoundary";
import { LocateSheet } from "./LocateSheet";
import { useFurnitureEditor } from "../furnishings/FurnitureEditorContext";
import { useFurnishings } from "../furnishings/FurnishingsProvider";
import { ScopedBrowser } from "../ScopedBrowser";
import { houseDocumentsOrigin } from "../HouseDocumentsLink";
import { SelectionDetails } from "../SelectionDetails";
import { ToolPalette } from "../ToolPalette";
import { CameraNavigation } from "../CameraNavigation";
import { PhoneCanvasHint } from "../CanvasHints";
import { EntryButtons } from "../../xr/EntryButtons";
import { ViewSettings } from "../ViewControls";
import { DownloadImageButton } from "../DownloadImageButton";
import { RoutePath3D } from "../routeEditor/RoutePath3D";

type Panel="browse"|"details"|"view"|null;
export function PhoneHouse({workspaceRef}:{workspaceRef:RefObject<HTMLDivElement|null>}){
 const active=useRecordActivity();
 const runtime=useHouseRuntime();const [panel,setPanel]=useState<Panel>(()=>houseDocumentsOrigin() ? "browse" : null);
 const panelRef=useRef<Panel>(panel);useEffect(()=>{panelRef.current=panel;},[panel]);
 const browseButton=useRef<HTMLButtonElement>(null),detailsButton=useRef<HTMLButtonElement>(null),viewButton=useRef<HTMLButtonElement>(null);
 const inspectorDetails = useRef<HTMLElement>(null);
 const focusInspectorOnClose = useRef(false);
 const fixNavigationPending = useRef(false);
 const furniture=useFurnitureEditor();const furnishings=useFurnishings();
 const state=useHouseStore(useShallow(s=>({index:s.index,selection:s.selection,background:s.background,editing:s.editing,routeDraft:s.routeDraft,newRoute:s.routeDraftIsNew,saving:s.editorSaving,announcement:s.announcement})));
 useEffect(()=>runtime.store.subscribe((next,previous)=>{
   if(next.editing&&!previous.editing)setPanel(next.editing.placementId?"details":"browse");
   else if(next.routeDraft&&!previous.routeDraft)setPanel(next.routeDraftIsNew?"browse":"details");
   else if(next.selection&&next.selection!==previous.selection&&panelRef.current===null)setPanel("details");
 }),[runtime]);
 useEffect(()=>{if(!furnishings.selectedId)return;const id=requestAnimationFrame(()=>setPanel("details"));return()=>cancelAnimationFrame(id);},[furnishings.selectedId]);
 const equipmentId=state.selection?.kind==="equipment"?state.selection.id:null;
 const editing=!!state.editing||!!state.routeDraft||!!furniture.draft;
 return <div ref={workspaceRef} tabIndex={-1} className="relative flex h-full min-h-0 flex-col bg-paper" data-testid="vh-phone-workspace">
  <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-2 py-1"><button onClick={()=>setPanel("browse")} className="min-h-11 min-w-0 flex-1 truncate text-left text-sm font-medium">House</button><EntryButtons/><FullscreenButton/></header>
  <div className="relative min-h-0 flex-1" role="application" tabIndex={0} aria-label="House 3D view"><HouseCanvasBoundary><HouseCanvasLazy background={state.background}/></HouseCanvasBoundary><ToolPalette/><div className="absolute right-2 top-2 rounded-md border border-line bg-surface/95"><CameraNavigation/></div><PhoneCanvasHint/>{state.routeDraft?<RoutePath3D/>:null}</div>
  <nav aria-label="House tools" className="grid shrink-0 grid-cols-3 gap-1 border-t border-line bg-surface px-2 py-1"><Button ref={browseButton} variant="ghost" icon={<ListTree/>} onClick={()=>setPanel("browse")}>Browse / Add</Button><Button ref={detailsButton} variant="ghost" icon={<Info/>} onClick={()=>setPanel("details")}>Details</Button><Button ref={viewButton} variant="ghost" icon={<SlidersHorizontal/>} onClick={()=>setPanel("view")}>View</Button></nav>
  <Sheet keepMounted returnFocusRef={browseButton} open={panel==="browse"} onOpenChange={open=>{if(!open)setPanel(null);}} title="Browse and add" description="Find a place or add an item to your house."><ScopedBrowser onInspect={()=>setPanel("details")}/></Sheet>
  <Sheet keepMounted returnFocusRef={detailsButton} open={panel==="details"} onOpenChange={open=>{if(!open&&!state.saving)setPanel(null);}} title="Selected item" description={editing?"Close to keep this draft; Save or Cancel finishes it.":"Inspect the selection or open its full record."}>
   {equipmentId&&!state.editing?<LocateSheet placementId={equipmentId}/>:null}
   <section ref={inspectorDetails} tabIndex={-1} aria-label="Selected item details">
    <RecordActivityProvider active={active&&panel==="details"}><SelectionDetails/></RecordActivityProvider>
   </section>
   {!editing&&(state.selection||furnishings.selectedId)?<Button variant="ghost" onClick={()=>{runtime.select(null);furnishings.select(null);setPanel(null);}}>Deselect</Button>:null}
  </Sheet>
  <Sheet
   keepMounted
   returnFocusRef={viewButton}
   open={panel==="view"}
   onOpenChange={open=>{if(!open&&!fixNavigationPending.current)setPanel(current=>current==="view"?null:current);}}
   onCloseAutoFocus={event=>{
    if (!focusInspectorOnClose.current) return;
    focusInspectorOnClose.current = false;
    const target = inspectorDetails.current;
    if (target?.getClientRects().length) {
     event.preventDefault();
     target.focus();
    }
   }}
   title="View settings"
   description="Change how the house is shown."
  >
   <FloorControls inline/>
   <ViewSettings
    phone
    onFixNavigationPendingChange={pending=>{fixNavigationPending.current=pending;}}
    onFollowRoute={()=>{
     focusInspectorOnClose.current = true;
     setPanel("details");
    }}
   />
   <DownloadImageButton/>
  </Sheet>
  <p aria-live="polite" className="sr-only">{state.announcement}</p>
 </div>;
}
