"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProviderInput } from "@/server/services/providers";
import { Button, Panel } from "@/ui";
import { ProviderForm } from "./ProviderForm";

export function ProviderDetails({ providerId, initial, initialEditing, children }: {
  providerId: string; initial: ProviderInput; initialEditing: boolean; children: ReactNode;
}) {
  const [editing, setEditing] = useState(initialEditing);
  const interacted = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!interacted.current) return;
    if (editing) panel.current?.querySelector("input")?.focus();
    else editButton.current?.focus();
  }, [editing]);

  function changeMode(next: boolean) {
    interacted.current = true;
    setEditing(next);
    const url = new URL(window.location.href);
    if (url.pathname !== `/providers/${providerId}`) return;
    if (next) url.searchParams.set("edit", "1");
    else url.searchParams.delete("edit");
    const { vhRecord, vhEditorGuard } = window.history.state ?? {};
    window.history.replaceState({ vhRecord, vhEditorGuard }, "", url);
  }

  return (
    <div ref={panel}>
      <Panel title={editing ? "Contact details" : "Contact"} actions={!editing && (
        <Button ref={editButton} variant="secondary" size="sm" onClick={() => changeMode(true)}>Edit details</Button>
      )}>
        {editing
          ? <ProviderForm initial={initial} providerId={providerId} finishEditing={() => changeMode(false)} />
          : children}
      </Panel>
    </div>
  );
}
