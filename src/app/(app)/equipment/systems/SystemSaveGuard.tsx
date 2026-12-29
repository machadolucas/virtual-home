"use client";

import { useLayoutEffect, useRef } from "react";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";

const returnToAccount = "Sign-in changed. Check Systems under the original account before making this change again.";
export const systemSessionMessages = { account_changed: returnToAccount, unauthorized: returnToAccount };

/** Keep the marker in the originating record or page, outside the dialog portal.
 * Only a lost reply needs a navigation warning. Successful saves add no history entry. */
export function SystemSaveGuard({ active }: { active: boolean }) {
  const marker = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const scope = marker.current;
    if (!active || !scope) return;
    markEditorDirty(scope);
    return () => clearEditorDirty(scope);
  }, [active]);
  return active ? <span hidden ref={marker} /> : null;
}
