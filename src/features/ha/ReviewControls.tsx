"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Switch, toast } from "@/ui";
import { setHaIgnored } from "@/server/actions/ha/review";
import type { ReviewTarget } from "@/server/services/haReview";
export function IgnoreButton({ targets, ignored = false, label, onDone, accountId, disabled, onBusyChange }: {
  targets: ReviewTarget[]; ignored?: boolean; label?: string; onDone?: () => void;
  accountId?: string; disabled?: boolean; onBusyChange?: (busy: boolean) => void;
}) {
  const router = useRouter(); const [pending, start] = useTransition();
  async function change(value: boolean, undo = false) {
    if (!undo) onBusyChange?.(true);
    try {
      const result = await setHaIgnored({ targets, accountId, ignored: value });
      if (!result.ok) {
        toast({ title: "Could not change import preference", description: result.error === "ha_link_account_changed"
          ? "Sign in again before changing your selection." : result.error, tone: "error" });
        return;
      }
      router.refresh();
      // Undo may happen after a completely different set of devices was selected.
      if (!undo) onDone?.();
      toast({ title: value ? "Ignored in virtual-home" : "Restored to import choices",
        description: "Home Assistant and existing equipment links are unchanged.",
        action: undo ? undefined : { label: "Undo", onClick: () => { void change(!value, true); } } });
    } catch {
      toast({ title: "Could not confirm the change", description: "Refresh the device list before trying again.", tone: "error" });
    } finally {
      if (!undo) onBusyChange?.(false);
    }
  }
  return <Button variant="ghost" size="sm" loading={pending} disabled={disabled || !targets.length} onClick={() => start(() => change(!ignored))}>{label ?? (ignored ? "Restore" : "Ignore")}</Button>;
}
export function IgnoredItems({ items, showIgnored, accountId, onChange, disabled }: {
  items: (ReviewTarget & { name: string })[];
  showIgnored: boolean;
  accountId: string;
  onChange: (value: boolean) => void;
  disabled: boolean;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const targets = items.filter(item => selected.includes(`${item.kind}:${item.registryId}`));
  return <div className="space-y-2">
    <Switch label={`Show ignored items (${items.length})`} checked={showIgnored}
      disabled={disabled} onCheckedChange={onChange} />
    {items.length > 0 && <details>
      <summary className="cursor-pointer py-2 text-sm text-accent-text">Manage ignored items</summary>
      <p className="my-2 text-sm text-ink-3">Restore hidden or unavailable items here. This only changes Virtual Home.</p>
      <div className="max-h-72 overflow-y-auto">{items.map(item => {
        const key = `${item.kind}:${item.registryId}`;
        return <label key={key} className="flex min-h-11 items-center gap-2 border-b border-line py-2 text-sm">
          <input type="checkbox" checked={selected.includes(key)} disabled={disabled}
            onChange={event => setSelected(current => event.target.checked
              ? [...current, key] : current.filter(value => value !== key))} />
          <span className="min-w-0 flex-1 wrap-anywhere">{item.name} <span className="text-ink-3">· {item.kind}</span></span>
        </label>;
      })}</div>
      <IgnoreButton ignored accountId={accountId} disabled={disabled} targets={targets}
        label={`Restore selected (${targets.length})`} onDone={() => setSelected([])} />
    </details>}
  </div>;
}
