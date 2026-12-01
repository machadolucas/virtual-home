"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Tabs } from "@/ui/Tabs";

const ITEMS = [
  { value: "overview", label: "Overview" },
  { value: "maintenance", label: "Maintenance" },
  { value: "documents", label: "Documents" },
  { value: "connections", label: "Connections" },
  { value: "history", label: "History" },
] as const;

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
  // A parked record remains mounted. Don't switch its tab in response to another record's URL.
  if (active && requested !== null && lastTab !== urlTab) setLastTab(urlTab);
  // A list link reopens the parked record at a bare URL. Retain the reader's place
  // and make it reloadable just like a fresh deep link.
  useEffect(() => {
    if (active && requested === null && lastTab !== "overview" &&
        !new URL(window.location.href).searchParams.has("tab")) putTabInUrl(href, lastTab);
  }, [active, href, lastTab, requested]);

  return (
    <Tabs
      ariaLabel="Equipment details"
      items={ITEMS}
      value={lastTab}
      onValueChange={(tab) => putTabInUrl(href, tab)}
    >
      {children}
    </Tabs>
  );
}
