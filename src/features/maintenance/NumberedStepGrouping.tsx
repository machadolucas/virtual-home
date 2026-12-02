"use client";
import { useState } from "react";
import { Button } from "@/ui";
import { groupWrappedNumberedSteps } from "./writtenSteps";

export function NumberedStepGrouping({ text, existingCount, onChange }: {
  text: string; existingCount?: number; onChange: (text: string) => void;
}) {
  const [undo, setUndo] = useState<{ original: string; grouped: string } | null>(null);
  if (undo && text === undo.grouped) {
    return <Button size="sm" variant="ghost" className="self-start" onClick={() => {
      onChange(undo.original);
      setUndo(null);
    }}>Undo grouping</Button>;
  }
  const group = groupWrappedNumberedSteps(text, existingCount);
  if (!group) return null;
  return <Button size="sm" variant="secondary" className="self-start" onClick={() => {
    setUndo({ original: text, grouped: group.text });
    onChange(group.text);
  }}>Use {group.count} numbered steps</Button>;
}
