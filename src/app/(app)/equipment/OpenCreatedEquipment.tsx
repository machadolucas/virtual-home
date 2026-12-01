"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";

const marker = "#open-created-equipment=";

export function createdEquipmentHubHref(id: string) {
  return `/equipment${marker}${encodeURIComponent(id)}` as const;
}

/**
 * A direct creator is itself a main route. Finish its save on the real directory before opening
 * the new record, so a later server action can refresh that background without intercepting it.
 */
export function OpenCreatedEquipment() {
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    if (pathname !== "/equipment" || !location.hash.startsWith(marker)) return;
    const id = location.hash.slice(marker.length);
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return;
    // Leave the clean directory in Back history and consume the handoff once.
    window.history.replaceState(window.history.state, "", location.pathname + location.search);
    router.push(`/equipment/${id}`, { scroll: false });
  }, [pathname, router]);
  return null;
}
