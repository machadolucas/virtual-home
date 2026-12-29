"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Tabs } from "@/ui/Tabs";
import { Button } from "@/ui";
import { useEquipmentCareDraft } from "@/features/assets/EquipmentCareSetup";

const ITEMS = [
  { value: "overview", label: "Overview" },
  { value: "maintenance", label: "Maintenance" },
  { value: "documents", label: "Documents" },
  { value: "connections", label: "Connections" },
  { value: "history", label: "History" },
] as const;

type EquipmentTab = typeof ITEMS[number]["value"];
const TabNavigation = createContext<((tab: EquipmentTab, manualCare?: boolean) => void) | null>(null);

export function ManualCareShortcut({ count }: { count: number }) {
  const navigate = useContext(TabNavigation);
  const draft = useEquipmentCareDraft();
  if (!draft && !count) return null;
  return <Button size="sm" className="min-h-11 md:min-h-8" onClick={() => navigate?.("overview", true)}>
    {draft ? "Resume reminder draft" : `Review manual suggestions (${count})`}
  </Button>;
}

export function EquipmentTabShortcut({ tab, children }: { tab: EquipmentTab; children: ReactNode }) {
  const navigate = useContext(TabNavigation);
  return (
    <Button size="sm" variant="secondary" onClick={() => navigate?.(tab)} className="min-h-11 md:min-h-8">
      {children}
    </Button>
  );
}

function putTabInUrl(href: string, tab: string) {
  const url = new URL(window.location.href);
  if (url.pathname !== href || url.searchParams.get("tab") === tab) return;
  url.searchParams.set("tab", tab);
  // Let Next carry its router state forward and keep our record opener and draft guard.
  const { vhRecord, vhEditorGuard } = window.history.state ?? {};
  window.history.replaceState({ vhRecord, vhEditorGuard }, "", url);
}

export function EquipmentTabs({ assetId, children }: { assetId: string; children: ReactNode }) {
  const href = `/equipment/${assetId}`;
  const pathname = usePathname();
  const search = useSearchParams();
  const requested = search.get("tab");
  const urlTab = ITEMS.find((item) => item.value === requested)?.value ?? "overview";
  const [lastTab, setLastTab] = useState(urlTab);
  const active = pathname === href;
  const tabsRoot = useRef<HTMLDivElement>(null);
  const focusTab = useRef<EquipmentTab | null>(null);
  const showCare = useRef(false);
  // A parked record remains mounted. Don't switch its tab in response to another record's URL.
  if (active && requested !== null && lastTab !== urlTab) setLastTab(urlTab);
  // A list link reopens the parked record at a bare URL. Retain the reader's place
  // and make it reloadable just like a fresh deep link.
  useEffect(() => {
    if (active && requested === null && lastTab !== "overview" &&
        !new URL(window.location.href).searchParams.has("tab")) putTabInUrl(href, lastTab);
  }, [active, href, lastTab, requested]);

  useLayoutEffect(() => {
    if (!active) return;
    const list = tabsRoot.current?.querySelector<HTMLElement>('[role="tablist"]');
    const tab = list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    // A deep link can open a tab beyond the edge of a phone. Scroll just the strip,
    // leaving the record at its requested position and preserving alert focus.
    if (list && tab) {
      const bounds = list.getBoundingClientRect();
      const selected = tab.getBoundingClientRect();
      if (selected.left < bounds.left || selected.right > bounds.right) {
        list.scrollLeft += selected.left - bounds.left + (selected.width - bounds.width) / 2;
      }
    }
    if (focusTab.current !== lastTab) return;
    focusTab.current = null;
    if (showCare.current) {
      showCare.current = false;
      // Radix may mount panel children in a second commit after the tab selection.
      const frame = requestAnimationFrame(() => {
        const card = tabsRoot.current?.querySelector<HTMLElement>("[data-manual-care]");
        if (!card) { tab?.focus(); return; }
        if (card instanceof HTMLDetailsElement) card.open = true;
        (card.querySelector("summary") ?? card).focus({ preventScroll: true });
        card.scrollIntoView({ block: "start" });
      });
      return () => cancelAnimationFrame(frame);
    }
    // The shortcut's original panel has closed. Focus the new tab.
    tab?.focus();
  }, [active, lastTab]);

  return (
    <div ref={tabsRoot}>
      <TabNavigation.Provider value={(tab, manualCare) => {
        if (!active) return;
        showCare.current = Boolean(manualCare);
        focusTab.current = tab;
        putTabInUrl(href, tab);
      }}>
        <Tabs
          ariaLabel="Equipment details"
          items={ITEMS}
          value={lastTab}
          onValueChange={(tab) => putTabInUrl(href, tab)}
        >
          {children}
        </Tabs>
      </TabNavigation.Provider>
    </div>
  );
}
