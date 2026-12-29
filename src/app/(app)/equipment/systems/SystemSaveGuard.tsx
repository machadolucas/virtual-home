"use client";

import { useLayoutEffect, useRef } from "react";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { toast } from "@/ui";
import type { useRouter } from "next/navigation";

const returnToAccount = "Sign-in changed. Check Systems under the original account before making this change again.";
export const systemSessionMessages = { account_changed: returnToAccount, unauthorized: returnToAccount };

/** A paused edit belongs to the system behind the dialog, even after its portal closes. */
export function hasSystemDraft(systemId: string) {
  return [...document.querySelectorAll<HTMLElement>("[data-system-draft]")]
    .some(marker => marker.dataset.systemDraft === systemId);
}

/** Automatic navigation after a second save must not unmount a paused system edit. */
export function showSavedSystem(router: ReturnType<typeof useRouter>, id: string) {
  if (!document.querySelector("[data-paused-system]")) {
    router.push(`/equipment/systems?system=${encodeURIComponent(id)}`);
    return;
  }
  toast({ title: "System saved", description: "Your paused changes are still on this page.", tone: "success" });
  router.refresh();
}

/** Keep the marker in the originating record or page, outside the dialog portal. */
export function SystemSaveGuard({ active, systemId, paused }: { active: boolean; systemId?: string; paused?: boolean }) {
  const marker = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const scope = marker.current;
    if (!active || !scope) return;
    markEditorDirty(scope);
    return () => clearEditorDirty(scope);
  }, [active]);
  return active ? <span hidden data-system-draft={systemId} data-paused-system={paused || undefined} ref={marker} /> : null;
}
