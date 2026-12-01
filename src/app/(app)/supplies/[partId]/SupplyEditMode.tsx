"use client";

import { createContext, useContext, useState, type ComponentProps, type ReactNode } from "react";
import { Pencil } from "lucide-react";
import { Button } from "@/ui";
import { PartForm } from "../PartForm";

type EditMode = { editing: boolean; setEditing: (editing: boolean) => void };
const SupplyEditContext = createContext<EditMode | null>(null);

export function SupplyEditMode({
  initialEditing,
  children,
}: {
  initialEditing: boolean;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(initialEditing);
  return <SupplyEditContext.Provider value={{ editing, setEditing }}>{children}</SupplyEditContext.Provider>;
}

export function SupplyEditButton() {
  const { editing, setEditing } = useSupplyEditMode();
  if (editing) return null;
  return (
    <Button variant="secondary" onClick={() => setEditing(true)}>
      <Pencil aria-hidden="true" className="size-4" />
      Edit details
    </Button>
  );
}

export function SupplyEditContent({
  form,
  children,
}: {
  form: Omit<ComponentProps<typeof PartForm>, "onDiscard">;
  children: ReactNode;
}) {
  const { editing, setEditing } = useSupplyEditMode();
  return (
    <>
      {editing ? <PartForm {...form} onDiscard={() => setEditing(false)} /> : null}
      {/* A draft in a separate stock dialog can still be waiting for a retry. */}
      <div hidden={editing} className={editing ? undefined : "contents"}>{children}</div>
    </>
  );
}

function useSupplyEditMode() {
  const mode = useContext(SupplyEditContext);
  if (!mode) throw new Error("Supply edit controls must be inside SupplyEditMode");
  return mode;
}
