import Link from "next/link";
import type { TaskTarget } from "@/server/queries/maintenance/targets";

/** Use the occurrence's own target. Its schedule may have moved to another unit.
 * Task and plan details already have a separate View system action. */
export function TargetName({ target, condition, inList }: {
  target: Pick<TaskTarget, "id" | "name" | "kind">;
  condition?: boolean;
  inList?: boolean;
}) {
  const name = target.name;
  const id = encodeURIComponent(target.id);
  const style = "inline-flex min-h-9 max-w-full items-center text-accent-text underline decoration-line-strong underline-offset-2 [overflow-wrap:anywhere] hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
  if (target.kind === "asset") {
    const tab = condition ? "connections" : "maintenance";
    return <Link href={`/equipment/${id}?tab=${tab}`} prefetch={false} scroll={false} className={style}>
      {name}
    </Link>;
  }
  if (inList && target.kind === "system") {
    return <Link href={`/equipment/systems?system=${id}`} prefetch={false} className={style}>{name}</Link>;
  }
  return <span className={inList ? "text-ink-2 [overflow-wrap:anywhere]" : "[overflow-wrap:anywhere]"}>{name}</span>;
}
