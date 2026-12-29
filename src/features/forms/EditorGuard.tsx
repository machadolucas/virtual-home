"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { captureEditorInteraction, confirmDiscardEdits, confirmEditorNavigation, editorScope, hasUnsavedEdits, markEditorDirty, subscribeUnsaved } from "./unsaved";
import { isRecordPath } from "@/features/records/navigation";
import { subscribeHouseholdActivity } from "@/features/events/householdActivity";
/** Protect marked editors and defer remote refreshes until locally typed work has been saved. */
export function EditorGuard() {
  const router = useRouter();
  useEffect(() => {
    let deferredRefresh = false; let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let sentinel = false; let consuming = false;
    // A successful step save can clear the final draft and move focus in the same
    // turn. Let the person following the steps finish navigating before a record refresh.
    const shouldWait = () => document.visibilityState === "hidden" || hasUnsavedEdits() ||
      Boolean(document.activeElement?.closest("[data-hold-refresh-on-focus]"));
    const flush = () => {
      clearTimeout(refreshTimer);
      deferredRefresh = true;
      if (shouldWait()) return;
      refreshTimer = setTimeout(() => {
        if (shouldWait()) return;
        deferredRefresh = false;
        router.refresh();
      }, 250);
    };
    const resumeWhenVisible = () => {
      if (deferredRefresh && document.visibilityState === "visible") flush();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) resumeWhenVisible();
    };
    const dirtyChanged = () => {
      if (hasUnsavedEdits(true) && !sentinel) {
        // One same-URL entry lets Back ask before the editor is unmounted.
        if(!history.state?.vhEditorGuard) history.pushState({...history.state, vhEditorGuard:true}, "", location.href); sentinel=true;
      }
      if (!hasUnsavedEdits(true)) sentinel=false;
      if (!hasUnsavedEdits() && deferredRefresh) flush();
    };
    const unsub = subscribeUnsaved(dirtyChanged);
    const changed = (event: Event) => {
      const scope = editorScope(event.target);
      if (scope) markEditorDirty(scope);
    };
    const interacted = (event: Event) => captureEditorInteraction(event.target);
    const click = (event: MouseEvent) => {
      interacted(event);
      if(event.defaultPrevented || event.button!==0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const link = target?.closest<HTMLAnchorElement>("a[href]");
      if(link && !link.download && (!link.target || link.target === "_self")) {
        if(!confirmEditorNavigation(new URL(link.href,location.href))){event.preventDefault();event.stopPropagation();}
      }
      const cancel = target?.closest<HTMLButtonElement>("button[data-discard-editor]");
      if(cancel) {
        if(!confirmDiscardEdits(editorScope(cancel))){event.preventDefault();event.stopPropagation();}
        else { const owner=cancel.closest<HTMLElement>("[data-record-scope]"); if(owner) window.dispatchEvent(new CustomEvent("vh-record-discard",{detail:owner.dataset.recordScope})); }
      }
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {if(hasUnsavedEdits()){event.preventDefault();event.returnValue="";}};
    const pop = (event: PopStateEvent) => {
      if(consuming){consuming=false;event.stopImmediatePropagation();return;}
      if(!sentinel)return;
      // Returning through a record chain or to its retained background is not a discard.
      if(event.state?.vhEditorGuard || isRecordPath(location.pathname))return;
      event.stopImmediatePropagation();
      if(confirmDiscardEdits()){sentinel=false;history.back();}
      else {consuming=true;history.forward();}
    };
    const resumeAfterFocus = (event: FocusEvent) => {
      if (deferredRefresh && event.target instanceof Element && event.target.closest("[data-hold-refresh-on-focus]")) {
        queueMicrotask(flush);
      }
    };
    document.addEventListener("focusout", resumeAfterFocus);
    document.addEventListener("visibilitychange", resumeWhenVisible);
    window.addEventListener("pageshow", restore);
    const unsubscribeActivity = subscribeHouseholdActivity(flush);
    window.addEventListener("beforeunload",beforeUnload);
    window.addEventListener("popstate",pop,true);
    // Let controlled inputs handle the change before notifying draft subscribers, which can rerender the record.
    document.addEventListener("input", changed);
    document.addEventListener("change", changed);
    document.addEventListener("submit", interacted, true);
    document.addEventListener("click", click, true);
    return () => {
      unsub();
      unsubscribeActivity();
      document.removeEventListener("focusout", resumeAfterFocus);
      document.removeEventListener("visibilitychange", resumeWhenVisible);
      window.removeEventListener("pageshow", restore);
      clearTimeout(refreshTimer);
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("popstate", pop, true);
      document.removeEventListener("submit", interacted, true);
      document.removeEventListener("input", changed);
      document.removeEventListener("change", changed);
      document.removeEventListener("click", click, true);
    };
  },[router]);
  return null;
}
