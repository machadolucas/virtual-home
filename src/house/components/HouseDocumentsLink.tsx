"use client";

import { useContext, useRef, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Files } from "lucide-react";
import { libraryHref } from "@/features/documents/libraryCategory";
import { HouseRuntimeContext } from "../hooks/useHouseStore";
import type { BrowseCategory } from "../model/propertySearch";
import { requestEditSwitch } from "./edit/confirmSwitch";

const documentsHref = libraryHref("", "house");

// Only this House history entry gets a return bookmark. Its model selection and URL stay intact.
export function houseDocumentsOrigin(): BrowseCategory | null {
  if (typeof window === "undefined" || location.pathname !== "/house") return null;
  const category: unknown = history.state?.vhHouseDocumentsBrowse;
  switch (category) {
    case "places": case "equipment": case "furniture": case "infrastructure": case "trees": return category;
    default: return null;
  }
}
function subscribeBack(onBack: () => void) {
  window.addEventListener("popstate", onBack);
  return () => window.removeEventListener("popstate", onBack);
}
export function useHouseDocumentsOrigin() {
  return useSyncExternalStore(subscribeBack, houseDocumentsOrigin, () => null);
}

const subscribeNothing = () => () => {};

export function HouseDocumentsLink({ category }: { category?: BrowseCategory }) {
  const runtime = useContext(HouseRuntimeContext);
  const router = useRouter();
  const link = useRef<HTMLAnchorElement>(null);
  function isSaving() {
    const state = runtime?.store.getState();
    return !!(state?.dirty.length || state?.saveState === "saving" || state?.editorSaving);
  }
  const saving = useSyncExternalStore(runtime?.store.subscribe ?? subscribeNothing, isSaving, () => false);
  function rememberBrowse() {
    if (category) history.replaceState({ ...history.state, vhHouseDocumentsBrowse: category }, "");
  }
  return <div>
    <Link ref={link} href={documentsHref} prefetch={false}
      aria-disabled={saving || undefined}
      className="inline-flex min-h-11 items-center gap-1.5 text-sm text-accent-text hover:underline md:min-h-8"
      onNavigate={event => {
        const state = runtime?.store.getState();
        if (isSaving()) {
          event.preventDefault();
          return;
        }
        if (!runtime || !(state?.editing || state?.routeDraft || state?.furnishingsEditing)) {
          rememberBrowse();
          return;
        }
        event.preventDefault();
        void requestEditSwitch(runtime, () => {
          rememberBrowse();
          router.push(documentsHref);
        }).then(moved => {
          if (!moved && link.current?.getClientRects().length) link.current.focus();
        });
      }}>
      <Files aria-hidden="true" className="size-4 shrink-0" />House drawings and documents
    </Link>
    {saving && <p role="status" className="text-xs text-ink-2">Saving a House change…</p>}
  </div>;
}
