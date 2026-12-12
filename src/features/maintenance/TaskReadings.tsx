"use client";

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { clearEditorDirty } from "@/features/forms/unsaved";

export interface ReadingDraft {
  checklistItemId: string;
  stepId: string | null;
  label: string;
  unit: string | null;
  kind: "text" | "number";
  raw: string;
  expected: string | null;
  conflict?: { latest: string | null };
  invalid: boolean;
  scope: HTMLElement;
  input: HTMLInputElement;
  reveal: () => void;
}

export function needsReview(draft: ReadingDraft) {
  return draft.conflict !== undefined && draft.expected !== draft.conflict.latest;
}

export function submittedReading(draft: ReadingDraft) {
  const { checklistItemId, stepId, expected } = draft;
  const raw = draft.raw.trim();
  return draft.kind === "number"
    ? { checklistItemId, stepId, expected, kind: "number" as const, value: raw === "" ? null : Number(raw) }
    : { checklistItemId, stepId, expected, kind: "text" as const, value: raw === "" ? null : raw };
}

function useReadingState() {
  const [drafts, setDrafts] = useState<ReadingDraft[]>([]);
  const lock = useRef<symbol | null>(null);
  const [owner, setOwner] = useState<symbol | null>(null);
  const acquire = useCallback((token: symbol, retry = false) => {
    if (lock.current !== null) return retry && lock.current === token;
    lock.current = token;
    setOwner(token);
    return true;
  }, []);
  const release = useCallback((token: symbol) => {
    if (lock.current !== token) return;
    lock.current = null;
    setOwner(null);
  }, []);
  const update = useCallback((id: string, value: ReadingDraft | null) => {
    setDrafts(old => {
      const remaining = old.filter(item => item.checklistItemId !== id);
      return value ? [...remaining, value] : remaining;
    });
  }, []);
  function clearSaved() {
    for (const draft of drafts) clearEditorDirty(draft.scope);
    setDrafts([]);
  }
  return { drafts, owner, acquire, release, update, clearSaved };
}

const TaskReadings = createContext<ReturnType<typeof useReadingState> | null>(null);

export function TaskReadingsProvider({ children }: { children: ReactNode }) {
  const value = useReadingState();
  return <TaskReadings.Provider value={value}>{children}</TaskReadings.Provider>;
}

export function useTaskReadings() {
  const readings = useContext(TaskReadings);
  if (!readings) throw new Error("Missing task reading context");
  return readings;
}
