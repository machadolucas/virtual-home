"use client";
/**
 * The desktop toolbar opens gesture help on demand, leaving the canvas controls reachable.
 * The phone keeps its brief touch hint, with the same per-browser dismissal preference.
 */
import { useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { useHouseStore } from "../hooks/useHouseStore";
import { SHORTCUTS } from "../hooks/useKeyboardShortcuts";
import { CircleHelp, X } from "lucide-react";
import { Button, Dialog, IconButton, Kbd } from "@/ui";

const STORAGE_KEY = "vh.house.hintsSeen";

let seenCache: boolean | null = null;
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) === "1";
  } catch {
    // A browser that blocks storage shows the hint every time, which is the safe way round: an
    // extra reminder costs a glance, a missing one costs the whole interaction model.
    return false;
  }
}

function getSnapshot(): boolean {
  seenCache ??= read();
  return seenCache;
}

/** The server cannot know, and must agree with the first client render: assume seen, then correct. */
function getServerSnapshot(): boolean {
  return true;
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

export function setHintsSeen(seen: boolean): void {
  seenCache = seen;
  try {
    if (seen) globalThis.localStorage?.setItem(STORAGE_KEY, "1");
    else globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // Not persisting is survivable; the state still applies for this session.
  }
  for (const listener of listeners) listener();
}

const GESTURES: ReadonlyArray<{ do: string; get: string }> = [
  { do: "Drag", get: "turn the house around" },
  { do: "Shift + drag / Pan", get: "move sideways, up or down" },
  { do: "Scroll", get: "zoom in and out" },
  { do: "Click", get: "select a room, a surface or a thing" },
  { do: "Double-click", get: "fly to what you clicked" },
];

export function PhoneCanvasHint() {
  const seen = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  if (seen) return null;
  return <aside aria-label="How to use the 3D view" className="pointer-events-auto absolute bottom-2 right-2 left-2 z-10 flex items-center gap-2 rounded-md border border-line bg-surface/95 px-3 py-1 shadow-pop"><p className="flex-1 text-xs text-ink-2">Drag to turn · two fingers to pan or pinch to zoom.</p><IconButton label="Dismiss this hint" size="sm" variant="ghost" icon={<X aria-hidden="true" />} onClick={() => setHintsSeen(true)} /></aside>;
}

export type DesktopHelp = { open: boolean; view: "gestures" | "shortcuts" };

export function DesktopCanvasHelp({ help, onChange, opener }: {
  help: DesktopHelp;
  onChange: (help: DesktopHelp, from?: HTMLElement | null) => void;
  opener: RefObject<HTMLElement | null>;
}) {
  const inputPreset = useHouseStore((s) => s.inputPreset);
  const seen = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLSpanElement>(null);
  const shortcuts = help.view === "shortcuts";
  useLayoutEffect(() => {
    if (help.open) title.current?.focus();
  }, [help.open, help.view]);

  const close = () => onChange({ ...help, open: false });
  return (
    <Dialog
      open={help.open}
      onOpenChange={(open) => {
        if (open) onChange({ open: true, view: "gestures" }, trigger.current);
        else close();
      }}
      onOpenAutoFocus={(event) => {
        if (!title.current) return;
        event.preventDefault();
        title.current.focus();
      }}
      returnFocusRef={opener}
      size="sm"
      title={<span ref={title} tabIndex={-1}>{shortcuts ? "Keyboard shortcuts" : "How to use the 3D view"}</span>}
      description={shortcuts ? "Keyboard controls for the House workspace." : "Move the camera and inspect the house."}
      trigger={<Button ref={trigger} size="sm" variant={seen ? "ghost" : "secondary"} icon={<CircleHelp aria-hidden="true" />}>3D help</Button>}
      footer={shortcuts ? <Button size="sm" onClick={() => {
        setHintsSeen(false);
        onChange({ open: true, view: "gestures" });
      }}>Show the “working the 3D view” hint again</Button> : <>
        <Button size="sm" variant="ghost" onClick={() => onChange({ open: true, view: "shortcuts" })}>Keyboard shortcuts</Button>
        {!seen && <Button size="sm" onClick={() => {
          setHintsSeen(true);
          close();
        }}>Dismiss this hint</Button>}
      </>}
    >
      {shortcuts ? <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {SHORTCUTS.map(({ keys, action }) => (
          <div key={keys} className="col-span-2 grid grid-cols-subgrid">
            <dt className="font-mono text-ink-3">{keys}</dt>
            <dd>{action}</dd>
          </div>
        ))}
      </dl> : <>
      {inputPreset === "trackpad" ? <p className="mb-3">Two fingers pan · pinch zooms · drag rotates.</p> : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {GESTURES.filter((gesture) => inputPreset !== "trackpad" || gesture.do !== "Scroll").map((gesture) => (
          <div key={gesture.do} className="col-span-2 grid grid-cols-subgrid">
            <dt className="font-medium text-ink-2">{gesture.do}</dt>
            <dd className="text-ink-3">{gesture.get}</dd>
          </div>
        ))}
      </dl>

      <p className="mt-3 border-t border-line pt-3">
        The tools on the left choose what dragging does. In the house view, hold <Kbd>Space</Kbd> for
        the camera or press <Kbd>?</Kbd> for shortcuts.
      </p>
      </>}
    </Dialog>
  );
}
