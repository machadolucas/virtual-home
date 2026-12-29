"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CalendarPlus, Pencil } from "lucide-react";
import { confirmDiscardEdits, recordHasUnsavedEdits } from "@/features/forms/unsaved";
import { PlanForm, type PlanFormProps } from "@/features/maintenance/PlanForm";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { Button, dismissToast, toast } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell/Page";

type PanelMode = "edit" | "setup";
export type EditablePlan = Omit<PlanFormProps, "mode" | "askSetup" | "setupOnly" | "onDiscard" | "onSaved" | "visible"> & { planId: string };

export function PlanRecordView({
  title, description, status, form, needsSetup, children,
}: {
  title: string;
  description: string | null;
  status: ReactNode;
  form: EditablePlan | null;
  needsSetup: boolean;
  children: ReactNode;
}) {
  const active = useRecordActivity();
  const [mounted, setMounted] = useState<PanelMode | null>(null);
  const [view, setView] = useState<PanelMode | null>(null);
  const formRegion = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const setupButton = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<"form" | PanelMode | null>(null);
  const wasActive = useRef(false);
  const href = form ? `/plans/${form.planId}` : null;
  const setupLink = useSearchParams().get("view") === "setup";
  const openedFromLink = useRef(false);
  const savedNotice = useRef<string | null>(null);

  useEffect(() => {
    if (!active || !setupLink) {
      openedFromLink.current = false;
      return;
    }
    if (openedFromLink.current || !href || !needsSetup) return;
    const frame = requestAnimationFrame(() => {
      openedFromLink.current = true;
      // Another entry point may have parked the plan's full editor with changes.
      focusNext.current = "form";
      if (mounted === "edit" && recordHasUnsavedEdits(href)) {
        setView("edit");
        return;
      }
      setMounted("setup");
      setView("setup");
    });
    return () => cancelAnimationFrame(frame);
  }, [active, href, mounted, needsSetup, setupLink]);

  useEffect(() => {
    if (active) {
      wasActive.current = true;
      return;
    }
    if (!wasActive.current || !mounted || !href) return;
    const reset = setTimeout(() => {
      if (!recordHasUnsavedEdits(href)) {
        setMounted(null);
        setView(null);
      }
    }, 0);
    return () => clearTimeout(reset);
  }, [active, href, mounted]);

  useLayoutEffect(() => {
    if (!active || !focusNext.current) return;
    // The sheet can become active a frame after the editor appears. A member may already be typing.
    if (focusNext.current === "form" && formRegion.current?.contains(document.activeElement)) {
      focusNext.current = null;
      return;
    }
    const target = focusNext.current === "form" ? heading.current
      : focusNext.current === "setup" ? setupButton.current ?? editButton.current : editButton.current;
    if (target) {
      focusNext.current = null;
      target.focus();
    }
  }, [active, view]);

  function open(next: PanelMode) {
    if (mounted !== next && formRegion.current && !confirmDiscardEdits(formRegion.current)) return;
    if (savedNotice.current) dismissToast(savedNotice.current);
    focusNext.current = "form";
    setMounted(next);
    setView(next);
  }

  function showPlan(keepDraft = false) {
    focusNext.current = mounted === "setup" && keepDraft ? "setup" : "edit";
    setView(null);
    if (!keepDraft || !href || !recordHasUnsavedEdits(href)) setMounted(null);
  }

  return (
    <PageScroll>
      <PageHeader
        eyebrow={<Link href="/plans" className="hover:underline">Maintenance plans</Link>}
        title={title}
        description={view === null ? description ?? undefined : undefined}
        actions={
          <>
            {status}
            {form && view === null ? (
              <>
                {needsSetup ? (
                  <Button variant="primary" ref={setupButton} icon={<CalendarPlus aria-hidden="true" />} onClick={() => open("setup")}>
                    Set a starting point
                  </Button>
                ) : null}
                <Button variant="secondary" ref={editButton} icon={<Pencil aria-hidden="true" />} onClick={() => open("edit")}>
                  Edit plan
                </Button>
              </>
            ) : null}
            {view !== null ? <Button variant="secondary" onClick={() => showPlan(true)}>View plan</Button> : null}
          </>
        }
      />
      {view === null ? children : null}
      {form && mounted ? (
        <div ref={formRegion} hidden={view === null} className={view === null ? undefined : "space-y-4"}>
          <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold text-ink">
            {mounted === "edit" ? "Edit maintenance plan" : "Set up the schedule"}
          </h2>
          {mounted === "edit" && <p className="text-sm text-ink-3">
            {setupLink && needsSetup
              ? "Save your plan edits or choose View plan to return to the starting point."
              : "The open task keeps its schedule and instructions. Changes to required supplies also apply to open work."}
          </p>}
          <PlanForm
            key={mounted}
            {...form}
            mode="edit"
            askSetup={mounted === "setup"}
            setupOnly={mounted === "setup"}
            visible={active && view !== null}
            canCancel={mounted === "edit"}
            onSaved={() => {
              if (mounted === "edit") savedNotice.current = toast({ title: "Plan saved.", tone: "success" });
              if (!href || !recordHasUnsavedEdits(href)) showPlan();
            }}
            onDiscard={() => {
              if (formRegion.current && confirmDiscardEdits(formRegion.current)) showPlan();
            }}
          />
        </div>
      ) : null}
    </PageScroll>
  );
}
