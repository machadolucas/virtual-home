import Link from "next/link";
import { Badge, Panel, buttonClasses } from "@/ui";
import {
  describeSource,
  formatQty,
  type MaterialLine,
} from "@/features/maintenance/materials";
import { WaitingForMaterialsButton } from "@/features/maintenance/TaskActions";

/**
 * What this task needs, and whether the shelf actually has it.
 *
 * The proposed quantity uses today's stocked lot. Saving rechecks the amount and work date.
 */
export function MaterialsPanel({
  occurrenceId,
  materials,
  open,
  blocked,
}: {
  occurrenceId: string;
  materials: readonly MaterialLine[];
  /** Closed tasks show the list for reference but offer no "waiting" affordance. */
  open: boolean;
  /** Already marked as waiting: `blockTask` would refuse with `already_blocked`. */
  blocked: boolean;
}) {
  if (materials.length === 0) {
    return (
      <Panel title="Materials">
        <p className="text-sm text-ink-3">
          {open ? "No supplies planned. Use Add supply when recording work if you used a part." : "No supplies were planned."}
        </p>
      </Panel>
    );
  }

  const short = materials.filter((line) => line.isRequired && line.availableMilli < line.expectedQtyMilli);

  return (
    <Panel
      title="Materials"
      subtitle={open ? "Required quantities are filled in. Choose optional supplies only if used." : "Planned amounts and current stock"}
      flush
      footer={
        short.length === 0 ? (
          materials.some(line => line.isRequired) ? "Required supplies are in stock." : "All supplies are optional."
        ) : (
          <span className="text-blocked">
            {short.length} required {short.length === 1 ? "part is" : "parts are"} short.
          </span>
        )
      }
    >
      <ul>
        {materials.map((line) => {
          const enough = line.availableMilli >= line.expectedQtyMilli;
          return (
            <li
              key={line.partId}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line px-4 py-2.5 last:border-b-0"
            >
              <div className="min-w-0">
                <p className="text-sm text-ink">
                  <Link href={`/supplies/${encodeURIComponent(line.partId)}`} prefetch={false} scroll={false}
                    className="font-medium text-accent-text hover:underline">{line.partName}</Link>
                  {line.isRequired ? "" : " (optional)"}
                </p>
                <p className="text-xs text-ink-3">
                  {[line.spec, describeSource(line.source), line.lotLabel ? `Lot ${line.lotLabel}` : null]
                    .filter((piece): piece is string => piece !== null && piece.length > 0)
                    .join(" · ")}
                </p>
              </div>
              <p className="vh-tnum flex items-center gap-2 text-sm">
                <span className="text-ink-2">{formatQty(line.expectedQtyMilli, line.unit)}</span>
                <Badge tone={enough ? "ok" : line.isRequired ? "blocked" : "neutral"} size="sm">
                  {formatQty(line.availableMilli, line.unit)} in stock
                </Badge>
              </p>
            </li>
          );
        })}
      </ul>
      {open && short.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
          {/* Offering this on a task that is already waiting is offering an action that can only
              fail (`already_blocked`); the reason is on the task above, so saying it again here
              would be noise. */}
          {blocked ? null : (
            <WaitingForMaterialsButton
              occurrenceId={occurrenceId}
              partNames={short.map((line) => line.partName)}
            />
          )}
          <Link href="/supplies" className={buttonClasses({ variant: "ghost", size: "sm" })}>
            Open Supplies
          </Link>
        </div>
      ) : null}
    </Panel>
  );
}
