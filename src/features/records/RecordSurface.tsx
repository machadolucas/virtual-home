"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { Route } from "next";
import Link from "next/link";
import { recordHasUnsavedEdits, subscribeUnsaved } from "@/features/forms/unsaved";
import { RecordActivityProvider, RecordNameContext } from "./RecordActivity";
import { deriveNavigation, isRecordPath, matchingNavigation, type RecordNavigation } from "./navigation";
import { Sheet } from "@/ui/Sheet";

type QueryView = { name: string; value: string | null; exclude?: string | readonly string[] };
type Entry = { href: string; queryView?: QueryView; hub: string; title: string; compact?: boolean; children: ReactNode; intercepted: boolean; opener: HTMLElement | null; sourceOpener?: HTMLElement | null; generation?: number; navigation?:RecordNavigation };
type FocusReturn = { source: string; opener: HTMLElement; focused?: HTMLElement };

function currentViewUrl() { return location.pathname + location.search + location.hash; }

function focusReturnedOpener(root: HTMLElement, intent: FocusReturn) {
  const visible = (el: HTMLElement) => !el.closest("[hidden],[inert]") && el.getClientRects().length > 0;
  let target: HTMLElement | undefined;
  if (root.contains(intent.opener) && visible(intent.opener)) target = intent.opener;
  else if (intent.opener instanceof HTMLAnchorElement) {
    // A refresh may have replaced the row. Another retained record (or its hub) can
    // contain the very same link, so only consider controls in the returning sheet.
    const href = intent.opener.href;
    // Quick access and the Documents tab can show the same file with different
    // gallery URLs. Re-filing can also replace a row while the sheet is parked.
    const file = intent.opener.dataset.equipmentFile;
    const links = Array.from(root.querySelectorAll("a[href]")).filter((a): a is HTMLAnchorElement =>
      a instanceof HTMLAnchorElement && (file ? a.dataset.equipmentFile === file : a.href === href) && visible(a));
    if (links.length === 1) target = links[0];
    else {
      const label = (a: HTMLElement) => a.getAttribute("aria-label") ?? a.textContent?.trim();
      const matches = links.filter(a => label(a) === label(intent.opener));
      if (matches.length === 1) target = matches[0];
    }
  }
  if (!target) return false;
  if (target !== intent.focused || !root.contains(document.activeElement)) target.focus();
  if (document.activeElement === target) intent.focused = target;
  return document.activeElement === target;
}
// Some records have read-only views that must be able to open while a draft of the same record is parked.
function recordScope(entry: Pick<Entry, "href" | "queryView">) {
  const view = entry.queryView;
  return view && view.value !== null ? `${entry.href}?${new URLSearchParams({ [view.name]: view.value })}` : entry.href;
}
function matchesView(entry: Pick<Entry, "href" | "queryView">, pathname: string, search: URLSearchParams) {
  if (entry.href !== pathname) return false;
  const view = entry.queryView;
  if (!view) return true;
  const values = search.getAll(view.name);
  const exclusions = typeof view.exclude === "string" ? [view.exclude] : view.exclude;
  if (exclusions && (exclusions.some(name => search.has(name)) || values.length > 1)) return false;
  return (values.length === 1 ? values[0] : null) === view.value;
}

const Records = createContext<((entry: Omit<Entry,"opener">) => () => void) | null>(null);
const RecordOpener = createContext<((path: string, opener: HTMLElement) => void) | null>(null);
export function useRecordOpener() { return useContext(RecordOpener); }
const PreviousView = createContext<{ source: string; back: () => void } | null>(null);
export function usePreviousRecordView() { return useContext(PreviousView); }
/** Retained editor bodies live above route slots; changing a URL never silently discards a draft. */
export function RecordSurfaceProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname(); const router = useRouter();const search=useSearchParams().toString();
  const searchParams = new URLSearchParams(search);
  const [session]=useState(()=>crypto.randomUUID());
  const lastLocation=useRef({path:pathname,url:`${pathname}${search?`?${search}`:""}`});
  const transition=useRef<{to:string;from:string}|null>(null);
  const lastNavigation=useRef<RecordNavigation|null>(null);
  const lastNavigationScope=useRef<string|null>(null);
  const pendingFrom=useRef(new Map<string,string>());
  useEffect(() => {
    if (!isRecordPath(pathname)) {
      lastNavigation.current = null;
      lastNavigationScope.current = null;
    }
    const url = `${pathname}${search ? `?${search}` : ""}`;
    if (lastLocation.current.url !== url) {
      transition.current = { to: pathname, from: lastLocation.current.url };
      lastLocation.current = { path: pathname, url };
    }
    if (history.state?.vhRecord && history.state.vhRecord.href !== pathname) {
      const updatedState = { ...history.state };
      delete updatedState.vhRecord;
      history.replaceState(updatedState, "", location.href);
    }
  }, [pathname, search]);
  const previousLocation = useRef({ pathname, search });
  const focusReturnRef = useRef<FocusReturn | null>(null);
  const openers=useRef(new Map<string,HTMLElement>());
  const originOpeners=useRef(new Map<string,HTMLElement>());
  const rememberOpener = useCallback((path: string, opener: HTMLElement) => {
    focusReturnRef.current = null;
    if (!isRecordPath(path)) return;
    openers.current.set(path, opener);
    pendingFrom.current.set(path, location.pathname + location.search + location.hash);
    if (openers.current.size > 50) {
      const oldest = openers.current.keys().next().value!;
      openers.current.delete(oldest);
      pendingFrom.current.delete(oldest);
    }
  }, []);
  useEffect(() => {
    const capture = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link) return;
      const url = new URL(link.href, location.href);
      if (url.origin === location.origin) rememberOpener(url.pathname, link);
    };
    document.addEventListener("click", capture, true);
    return () => document.removeEventListener("click", capture, true);
  }, [rememberOpener]);
  const mounts=useRef(new Map<symbol,{scope:string;intercepted:boolean}>());
  const [entries, setEntries] = useState<Map<string,Entry>>(new Map());
  const [dirtyPaths,setDirtyPaths]=useState<string[]>([]);
  const [names, setNames] = useState(new Map<string, string>());
  const nameRecord = useCallback((scope: string, name: string | null) => {
    setNames(previous => {
      if ((previous.get(scope) ?? null) === name) return previous;
      const next = new Map(previous);
      if (name) next.set(scope, name);
      else next.delete(scope);
      return next;
    });
  }, []);
  useEffect(() => {
    const update = () => setDirtyPaths([...entries.keys()].filter(href => recordHasUnsavedEdits(href)));
    update();
    return subscribeUnsaved(update);
  }, [entries]);
  useEffect(()=>{const discard=(event:Event)=>{const href=(event as CustomEvent<string>).detail;setTimeout(()=>setEntries(previous=>{const next=new Map(previous);next.delete(href);return next;}),0);};window.addEventListener("vh-record-discard",discard);return()=>window.removeEventListener("vh-record-discard",discard);},[]);
  useEffect(()=>{
    const previous = previousLocation.current;
    previousLocation.current = { pathname, search };
    if (!previous.pathname.endsWith("/new")) return;
    const before = new URLSearchParams(previous.search);
    const after = new URLSearchParams(search);
    const timer = setTimeout(() => setEntries(current => {
      for (const [scope, entry] of current) {
        if (matchesView(entry, previous.pathname, before) && !matchesView(entry, pathname, after) && !recordHasUnsavedEdits(scope)) {
          const next = new Map(current);
          next.set(scope, { ...entry, generation: (entry.generation ?? 0) + 1 });
          return next;
        }
      }
      return current;
    }), 0);
    return () => clearTimeout(timer);
  }, [pathname, search]);
  const register = useCallback((entry: Omit<Entry,"opener">) => {
    const scope = recordScope(entry);
    let navigation:RecordNavigation|undefined;
    const sourceOpener = pendingFrom.current.has(entry.href) ? openers.current.get(entry.href) : null;
    if(matchesView(entry, location.pathname, new URLSearchParams(location.search))) {
      const from=pendingFrom.current.get(entry.href) ?? (transition.current?.to===entry.href ? transition.current.from : lastLocation.current.url);
      // Next can replace the same history entry during a server-action refresh and drop
      // our marker. Preserve its original opener and depth across that refresh. An actual
      // link activation starts a new entry, even when it opens a previously visited record.
      const currentEntry = matchingNavigation(history.state?.vhRecord, session, entry.href)
        ?? (lastNavigationScope.current === scope ? matchingNavigation(lastNavigation.current, session, entry.href) : null);
      navigation = deriveNavigation({
        session, href: entry.href, hub: entry.hub, intercepted: entry.intercepted,
        from, previous: lastNavigation.current,
        marker: pendingFrom.current.has(entry.href) ? undefined : currentEntry,
      });
      if(!navigation.direct && navigation.depth===1){const opener=openers.current.get(entry.href);if(opener)originOpeners.current.set(navigation.origin,opener);}
      pendingFrom.current.delete(entry.href);
      history.replaceState({...history.state,vhRecord:navigation},"",location.href);
      lastNavigation.current=navigation;
      lastNavigationScope.current=scope;
    }
    const token=Symbol();mounts.current.set(token,{scope,intercepted:entry.intercepted});
    setEntries(previous => {
      const existing = previous.get(scope);
      if (existing && existing.compact === entry.compact && existing.children === entry.children && existing.intercepted === entry.intercepted && (!navigation || existing.navigation===navigation)) return previous;
      const next = new Map(previous);
      next.set(scope, {
        ...entry,
        children: existing && recordHasUnsavedEdits(scope, [], true) ? existing.children : entry.children,
        generation: existing?.generation,
        navigation: navigation ?? existing?.navigation,
        sourceOpener: sourceOpener ?? (!navigation || existing?.navigation?.source === navigation.source ? existing?.sourceOpener : null),
        opener: (navigation && originOpeners.current.get(navigation.origin)) ?? openers.current.get(entry.href) ??
          existing?.opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
      });
      for (const [key] of next) { if(next.size <= 6)break; if(key !== scope && !recordHasUnsavedEdits(key))next.delete(key); }
      return next;
    });
    return ()=>{mounts.current.delete(token);setEntries(previous=>{const cached=previous.get(scope);if(!cached)return previous;const intercepted=[...mounts.current.values()].some(mount=>mount.scope===scope && mount.intercepted);if(cached.intercepted===intercepted)return previous;const next=new Map(previous);next.set(scope,{...cached,intercepted});return next;});};
  }, [session]);
  return <RecordOpener.Provider value={rememberOpener}><Records.Provider value={register}><RecordActivityProvider active={![...entries.values()].some(entry=>matchesView(entry,pathname,searchParams))}>{children}</RecordActivityProvider>
    {dirtyPaths.length > 0 && <details className="vh-record-drafts fixed z-20 overflow-y-auto overscroll-contain rounded-lg border border-line bg-surface p-3 text-sm shadow-overlay">
      <summary className="cursor-pointer">{dirtyPaths.length} unsaved {dirtyPaths.length === 1 ? "draft" : "drafts"}</summary>
      <ul className="mt-1 divide-y divide-line">{dirtyPaths.map((href, index) => {
        const name = names.get(href);
        const title = entries.get(href)?.title;
        const single = name && dirtyPaths.length === 1;
        return <li key={href}>
          <Link href={href as Route} scroll={false} aria-label={single ? title : undefined}
            aria-describedby={single ? `draft-name-${index}` : undefined}
            className="block min-h-11 py-2 text-accent-text [overflow-wrap:anywhere]">
            <span className={name ? "block text-xs text-ink-2" : undefined}>{title}</span>
            {name && <span id={`draft-name-${index}`} className="block font-medium">{name}</span>}
          </Link>
        </li>;
      })}</ul>
    </details>}
    {[...entries.values()].map(entry => <RetainedRecord key={`${recordScope(entry)}:${entry.generation??0}`} entry={entry}
      nameRecord={nameRecord} name={names.get(recordScope(entry))} dirty={dirtyPaths.includes(recordScope(entry))} active={matchesView(entry,pathname,searchParams)} close={() => {
    const navigation=matchingNavigation(history.state?.vhRecord,session,entry.href) ?? entry.navigation;
    if(navigation && !navigation.direct && navigation.depth>0) history.go(-navigation.depth);
    else router.replace((navigation?.origin ?? entry.hub) as Route,{scroll:false});
  }} focusReturnRef={focusReturnRef} />)}</Records.Provider></RecordOpener.Provider>;
}
function RetainedRecord({entry,active,close,focusReturnRef,nameRecord,name,dirty}:{
  entry:Entry;active:boolean;close:()=>void;focusReturnRef:RefObject<FocusReturn|null>;
  nameRecord: (scope: string, name: string | null) => void; name?: string; dirty: boolean;
}) {
  const router = useRouter();
  const scope = recordScope(entry);
  const reportName = useCallback((value: string | null) => nameRecord(scope, value), [nameRecord, scope]);
  const returnFocusRef=useRef<HTMLElement|null>(entry.opener);
  const bodyRef = useRef<HTMLDivElement>(null);
  const skipCloseFocus = useRef(false);
  useEffect(() => { if (active) skipCloseFocus.current = false; }, [active]);
  useEffect(()=>{if(active)returnFocusRef.current=entry.opener;},[active,entry.opener]);
  const source = entry.navigation?.source;
  function backToPreviousView() {
    const current = entry.navigation && matchingNavigation(history.state?.vhRecord, entry.navigation.session, entry.href);
    if (current && current.depth > 0 && current.source === source && location.pathname === entry.href) {
      if (source && entry.sourceOpener && isRecordPath(new URL(source, location.origin).pathname)) {
        focusReturnRef.current = { source, opener: entry.sourceOpener };
        skipCloseFocus.current = true;
      } else {
        returnFocusRef.current = entry.sourceOpener ?? entry.opener;
      }
      router.back();
    } else {
      router.replace(entry.hub as Route, { scroll: false });
    }
  }
  const previousView = source ? { source, back: backToPreviousView } : null;
  // On return the sheet must install its focus trap before a retained child dialog opens.
  // If both open in the same commit, each modal can hide the other from assistive technology.
  const [sheetReady, setSheetReady] = useState(false);
  if (!active && sheetReady) setSheetReady(false);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => setSheetReady(true));
    return () => cancelAnimationFrame(frame);
  }, [active]);
  // Rapid Back can reopen a retained sheet during its exit animation, without
  // remounting Radix's FocusScope. Recheck when active, and if fresh children replace
  // the restored link. A new keyboard/pointer action hands focus back to the user.
  useEffect(() => {
    const intent = focusReturnRef.current;
    const root = bodyRef.current;
    if (!active || !sheetReady || entry.href !== location.pathname || !intent || intent.source !== currentViewUrl() ||
        !root?.closest('[role="dialog"][data-state="open"]')) return;
    focusReturnedOpener(root, intent);
    const cancel = () => { if (focusReturnRef.current === intent) focusReturnRef.current = null; };
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", cancel, true);
    window.addEventListener("popstate", cancel);
    return () => {
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", cancel, true);
      window.removeEventListener("popstate", cancel);
    };
  }, [active, sheetReady, entry.href, entry.children, focusReturnRef]);
  const width = entry.compact ? "sm:!w-[min(48rem,calc(100vw-3rem))]" : "sm:!w-[min(76rem,calc(100vw-3rem))]";
  return <Sheet open={active} onOpenChange={open=>{if(!open)close();}} keepMounted scrollBody={false}
    onOpenAutoFocus={event => {
      const intent = focusReturnRef.current;
      if (active && entry.href === location.pathname && intent && intent.source === currentViewUrl() && bodyRef.current &&
          focusReturnedOpener(bodyRef.current, intent)) {
        event.preventDefault();
        return;
      }
      const target = event.target instanceof HTMLElement
        ? event.target.querySelector<HTMLElement>("[data-record-initial-focus]") : null;
      if (target?.getClientRects().length) {
        event.preventDefault();
        target.focus();
      }
    }}
    onCloseAutoFocus={event => { if (skipCloseFocus.current) event.preventDefault(); }}
    returnFocusRef={returnFocusRef} title={entry.compact ? entry.title : (
      <span className="flex min-w-0 items-center gap-2">
        <span className={name ? "shrink-0 text-sm font-medium text-ink-2" : undefined}>{entry.title}</span>
        {name && <span aria-hidden="true" data-record-name className="truncate" title={name}>· {name}</span>}
        {dirty && <span aria-hidden="true" className="ml-auto shrink-0 rounded bg-accent-soft px-2 py-1 text-xs text-accent-text" title="Closing keeps your draft in this tab">Draft</span>}
      </span>
    )} titleAs={entry.compact ? "h1" : "h2"} side="right"
    description={entry.compact ? "Close keeps your draft in this tab." : <span className="sr-only">
      {name && `${name}. `}Close returns to your starting view. Unfinished edits stay in this tab.
    </span>}
    className={`!inset-y-0 !right-0 !max-h-dvh !w-screen !rounded-none ${width}`}>
    <div ref={bodyRef} data-record-scope={recordScope(entry)} className="record-content h-full min-h-0">
      <RecordActivityProvider active={active && sheetReady}>
        <RecordNameContext.Provider value={entry.compact ? null : reportName}>
          <PreviousView.Provider value={previousView}>{entry.children}</PreviousView.Provider>
        </RecordNameContext.Provider>
      </RecordActivityProvider>
    </div>
  </Sheet>;
}
/** Shared adapter for a direct URL (hub behind it) and an intercepted contextual navigation. */
export function RecordSurface({href,hub,title,children,compact,queryView,intercepted=false}:Omit<Entry,"opener"|"intercepted">&{intercepted?:boolean}) {
  const register=useContext(Records);
  const queryName = queryView?.name;
  const queryValue = queryView?.value;
  const queryExclude = queryView?.exclude;
  const entry=useMemo(()=>({
    href,hub,title,children,compact,intercepted,
    queryView: queryName && queryValue !== undefined ? { name: queryName, value: queryValue, exclude: queryExclude } : undefined,
  }),[href,hub,title,children,compact,intercepted,queryName,queryValue,queryExclude]);
  useEffect(()=>register?.(entry),[register,entry]);
  return null;
}
