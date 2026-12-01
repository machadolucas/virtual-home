"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { createdEquipmentMarker } from "./new/links";

/**
 * A direct creator is itself a main route. Finish its save on the real directory before opening
 * the new record, so a later server action can refresh that background without intercepting it.
 */
export function OpenCreatedEquipment() {
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    if (pathname !== "/equipment" || !location.hash.startsWith(createdEquipmentMarker)) return;
    const id = location.hash.slice(createdEquipmentMarker.length);
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return;
    // Leave the clean directory in Back history and consume the handoff once.
    window.history.replaceState(window.history.state, "", location.pathname + location.search);
    router.push(`/equipment/${id}`, { scroll: false });
  }, [pathname, router]);
  return null;
}
