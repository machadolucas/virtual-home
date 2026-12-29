import Link from "next/link";
import type { SystemKind } from "@/db/schema";
import { SYSTEM_KIND_LABEL } from "@/features/assets/labels";
import { systemNameKey } from "@/features/assets/systemName";
import { Button, Checkbox } from "@/ui";

export type ActiveSystem = { id: string; name: string; kind: SystemKind };

export function matchingSystems(systems: ActiveSystem[], name: string, except?: string) {
  const key = systemNameKey(name);
  return key ? systems.filter(row => row.id !== except && systemNameKey(row.name) === key) : [];
}

/** Match the destination picker to the review even when the kind is also identical. */
export function systemOptions<T extends ActiveSystem>(systems: T[], hint: (row: T) => string) {
  const groups = Map.groupBy(systems, row => systemNameKey(row.name));
  return systems.map(row => {
    const siblings = groups.get(systemNameKey(row.name))!;
    return { value: row.id, hint: hint(row), label: siblings.length === 1 ? row.name
      : `${row.name} · ${reference(row, siblings)}` };
  });
}

function reference(row: ActiveSystem, siblings: ActiveSystem[]) {
  const suffix = row.id.slice(-8);
  return row.id.length <= 8 || siblings.some(item => item.id !== row.id && item.id.endsWith(suffix))
    ? `Ref ${row.id}` : `Ref …${suffix}`;
}

/** Reusing an existing system is always a separate choice. No members are submitted here. */
export function NameReview({ matches, onUse, onKeepSeparate, keepSeparate, disabled }: {
  matches: ActiveSystem[];
  onUse?: (id: string) => void;
  onKeepSeparate?: (checked: boolean) => void;
  keepSeparate?: boolean;
  disabled?: boolean;
}) {
  if (!matches.length) return null;
  return <div className="space-y-2 rounded-md border border-line p-3 text-sm [overflow-wrap:anywhere]">
    <p className="font-medium">{matches.length === 1
      ? "An active system already has this name." : `${matches.length} active systems already have this name.`}</p>
    <div className="max-h-44 space-y-1 overflow-y-auto">
      {matches.map(row => {
        const label = [row.name, SYSTEM_KIND_LABEL[row.kind], matches.length > 1 && reference(row, matches)]
          .filter(Boolean).join(" · ");
        return onUse ? (
          <Button key={row.id} type="button" className="h-auto! min-h-11 w-full justify-start! py-2 text-left sm:min-h-9"
            variant="secondary" disabled={disabled} onClick={() => onUse(row.id)}>
            <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">Use {label}</span>
          </Button>
        ) : (
          <Link key={row.id} prefetch={false} href={`/equipment/systems?system=${encodeURIComponent(row.id)}`}
            className="block py-2 text-accent-text underline" target="_blank" rel="noopener">
            Open {label} in a new tab
          </Link>
        );
      })}
    </div>
    {onKeepSeparate && <Checkbox label="Keep these systems separate with the same name"
      disabled={disabled} checked={Boolean(keepSeparate)} onCheckedChange={value => onKeepSeparate(value === true)} />}
  </div>;
}
