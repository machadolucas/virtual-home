"use client";

import { createContext, useContext, useLayoutEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Pencil } from "lucide-react";
import { Button } from "@/ui";
import { RecordName, useRecordActivity } from "@/features/records/RecordActivity";
import type { ReportedProduct } from "@/server/queries/assets/haProduct";
import { EquipmentForm, type EquipmentFormInitial, type Option } from "./EquipmentForm";
import type { ConsumableOption } from "./ConsumableRows";

type FormProps = {
  initial: EquipmentFormInitial;
  reported?: ReportedProduct;
  locations: readonly Option[];
  parents: readonly Option[];
  parts: readonly ConsumableOption[];
  systems: readonly Option[];
};
type EditMode = {
  editing: boolean;
  setEditing: (editing: boolean) => void;
  finishSave: (updatedAtMs: number) => void;
  awaitingRecord: boolean;
  refreshing: boolean;
  refresh: () => void;
};
const EditModeContext = createContext<EditMode | null>(null);

export function EquipmentEditMode({
  initialEditing,
  updatedAtMs,
  children,
}: {
  initialEditing: boolean;
  updatedAtMs: number;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(initialEditing);
  const [lastSavedAt, setLastSavedAt] = useState(0);
  const [refreshing, startTransition] = useTransition();
  const router = useRouter();
  const refresh = () => startTransition(() => router.refresh());
  const finishSave = (stamp: number) => {
    setLastSavedAt(stamp);
    setEditing(false);
    refresh();
  };
  return <EditModeContext.Provider value={{ editing, setEditing, finishSave,
    awaitingRecord: lastSavedAt > updatedAtMs, refreshing, refresh }}>{children}</EditModeContext.Provider>;
}

export function EquipmentEditButton() {
  const { editing, setEditing, awaitingRecord, refreshing, refresh } = useEditMode();
  if (editing) return null;
  if (awaitingRecord) return refreshing ? <span role="status">Loading saved details…</span> : (
    <Button variant="secondary" onClick={refresh}>Refresh saved details</Button>
  );
  return (
    <Button variant="secondary" onClick={() => setEditing(true)}>
      <Pencil aria-hidden="true" className="size-4" />
      Edit details
    </Button>
  );
}

export function EquipmentEditContent({
  form,
  children,
}: {
  form: FormProps;
  children: ReactNode;
}) {
  const { editing, setEditing, finishSave } = useEditMode();
  const active = useRecordActivity();
  const container = useRef<HTMLDivElement>(null);
  const previous = useRef(editing);
  useLayoutEffect(() => {
    if (!active || previous.current === editing) return;
    previous.current = editing;
    const root = container.current;
    root?.closest("[data-page-scroll]")?.scrollTo(0, 0);
    root?.querySelector("h1")?.focus({ preventScroll: true });
  }, [editing, active]);
  return <div ref={container} className="contents">{editing ? (
    <>
      <RecordName name={form.initial.name} />
      <h1 className="sr-only" tabIndex={-1}>Edit {form.initial.name}</h1>
      <EquipmentForm {...form} onDiscard={() => setEditing(false)} onSaved={finishSave} />
    </>
  ) : children}</div>;
}

function useEditMode() {
  const value = useContext(EditModeContext);
  if (!value) throw new Error("Equipment edit controls must be inside EquipmentEditMode");
  return value;
}
