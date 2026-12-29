"use client";
import { useState } from "react";
import Link from "next/link";
import { Button, Select } from "@/ui";
import { ProviderForm, type SavedProvider } from "./ProviderForm";
export interface ProviderChoice { value: string; label: string; hint?: string }
export function ProviderPicker({ value, onValueChange, options, id, describedBy, disabled, emptyValue = "", emptyLabel = "Choose provider…", onProviderAdded }: {
  value: string; onValueChange: (value: string) => void; options: readonly ProviderChoice[];
  id?: string; describedBy?: string; disabled?: boolean; emptyValue?: string; emptyLabel?: string;
  onProviderAdded?: (provider: SavedProvider) => void;
}) {
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState<ProviderChoice[]>([]);
  return <div className="flex flex-col gap-2"><Select id={id} describedBy={describedBy} disabled={disabled} value={value} onValueChange={onValueChange} options={[{ value: emptyValue, label: emptyLabel }, ...options, ...added.filter((o) => !options.some((p) => p.value === o.value))]} />
    <div className="flex flex-wrap gap-3 items-center"><Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => setOpen(true)}>Add provider</Button><Link href="/providers" target="_blank" rel="noopener noreferrer" className="text-xs text-accent-text underline">Manage providers ↗</Link></div>
    <ProviderForm inlineDialog={{ open, onOpenChange: setOpen }} onSaved={(provider) => {
      if (onProviderAdded) onProviderAdded(provider);
      else setAdded((current) => [...current, { value: provider.id, label: provider.name, hint: provider.trade ?? undefined }]);
      onValueChange(provider.id);
      setOpen(false);
    }} />
  </div>;
}
