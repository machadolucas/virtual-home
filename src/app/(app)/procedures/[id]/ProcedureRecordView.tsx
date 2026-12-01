"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Pencil } from "lucide-react";
import { confirmDiscardEdits, recordHasUnsavedEdits } from "@/features/forms/unsaved";
import { RecordSurface } from "@/features/records/RecordSurface";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { ProcedureEditor, type ProcedureEditorProps } from "@/features/maintenance/ProcedureEditor";
import { Button } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell/Page";

interface ProcedureViewProps {
  title: string;
  summary: string | null;
  readActions: ReactNode;
  initialEditing: boolean;
  publishedVersion: number | null;
  editor: Omit<ProcedureEditorProps, "titleInputRef" | "onViewInstructions" | "onPublished"> | null;
}

/** A stable client child of the retained sheet across server refreshes and draft reopenings. */
export function ProcedureSurface({
  id, version, intercepted, view, children,
}: {
  id: string;
  version: string | null;
  intercepted: boolean;
  view?: ProcedureViewProps;
  children: ReactNode;
}) {
  return (
    <RecordSurface href={`/procedures/${id}`} hub="/procedures" title="Procedure" queryView={{ name: "version", value: version }} intercepted={intercepted}>
      {view ? <ProcedureRecordView {...view}>{children}</ProcedureRecordView> : children}
    </RecordSurface>
  );
}

function ProcedureRecordView({
  title, summary, readActions, initialEditing, publishedVersion, editor, children,
}: ProcedureViewProps & { children: ReactNode }) {
  const router = useRouter();
  const active = useRecordActivity();
  const [editing, setEditing] = useState(initialEditing);
  const [savedVersion, setSavedVersion] = useState<number | null>(null);
  const waitingForInstructions = savedVersion !== null && (publishedVersion ?? 0) < savedVersion;
  const editorRegion = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const focusOnSwitch = useCallback((target: HTMLElement | null) => {
    if (target && moveFocus.current && !target.closest("[hidden], [inert]")) {
      moveFocus.current = false;
      target.focus();
    }
  }, []);

  useEffect(() => {
    if (active || initialEditing || !editing || !editor) return;
    const href = `/procedures/${editor.procedureId}`;
    const reset = setTimeout(() => {
      // A reopened sheet is briefly inactive while its focus trap mounts.
      if (location.pathname === href && !new URLSearchParams(location.search).has("version")) return;
      if (!recordHasUnsavedEdits(href)) setEditing(false);
    }, 0);
    return () => clearTimeout(reset);
  }, [active, initialEditing, editing, editor]);

  function viewInstructions() {
    if (!confirmDiscardEdits(editorRegion.current)) return;
    moveFocus.current = true;
    setEditing(false);
  }

  return (
    <PageScroll>
      <PageHeader
        eyebrow={<Link href="/procedures" className="hover:underline">Procedures</Link>}
        title={title}
        description={summary ?? undefined}
        actions={editing || waitingForInstructions ? null : (
          <>
            {readActions}
            {editor ? (
              <Button
                variant="secondary"
                ref={focusOnSwitch}
                icon={<Pencil aria-hidden="true" />}
                onClick={() => {
                  moveFocus.current = true;
                  setEditing(true);
                }}
              >
                Edit procedure
              </Button>
            ) : null}
          </>
        )}
      />
      {editing && editor ? (
        <div ref={editorRegion} className="contents">
          <ProcedureEditor
            {...editor}
            titleInputRef={focusOnSwitch}
            onViewInstructions={publishedVersion !== null ? viewInstructions : undefined}
            onPublished={version => {
              moveFocus.current = Boolean(editorRegion.current?.closest('[role="dialog"]'));
              setSavedVersion(version);
              setEditing(false);
            }}
          />
        </div>
      ) : waitingForInstructions ? (
        <div className="space-y-2">
          <p role="status">Version {savedVersion} saved. Opening the published instructions…</p>
          <Button size="sm" onClick={() => router.refresh()}>Reload instructions</Button>
        </div>
      ) : children}
    </PageScroll>
  );
}
