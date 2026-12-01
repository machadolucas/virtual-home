import { AlertTriangle, Info } from "lucide-react";
import Link from "next/link";
import { ConnectionPill, buttonClasses } from "@/ui";
import { formatInstant } from "@/features/maintenance/dueDate";
import type { MaintenanceHealth } from "@/server/queries/maintenance/status";

/**
 * The banner that says whether the machinery behind this page is running.
 *
 * It is deliberately **not** green-unless-proven: `unknown` renders as unknown, because "we have no
 * status row" is not "everything is fine" (`docs/ux.md` §5, CLAUDE.md rule 8). When everything is
 * healthy the banner collapses to a single quiet line, so a working system does not shout.
 */
export function HealthBanner({ health, tz }: { health: MaintenanceHealth; tz: string }) {
  if (health.kind === "ok") {
    return (
      <p className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        <ConnectionPill state={health.connection} />
        <span>
          {health.detail}
          {health.lastReminderCheckAtMs === null
            ? ""
            : ` Last check ${formatInstant(health.lastReminderCheckAtMs, tz)}.`}
        </span>
      </p>
    );
  }

  const severe = health.kind === "worker_down" || health.kind === "ha_auth_failed";

  return (
    <section aria-label="System status" className={`rounded-lg border bg-surface px-4 py-3 ${severe ? "border-overdue/45" : "border-due/45"}`}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            {severe ? <AlertTriangle aria-hidden="true" className="size-4 text-overdue" /> : <Info aria-hidden="true" className="size-4 text-due" />}
            {health.title}
          </h2>
          <p className="mt-1 text-sm text-ink-2">{health.consequence ?? health.detail}</p>
        </div>
        <Link href={health.href} className={buttonClasses({ variant: "ghost", size: "sm" })}>
          {health.href === "/settings/home-assistant" ? "Home Assistant settings" : "System settings"}
        </Link>
      </div>
      <details className="mt-1 text-xs text-ink-2">
        <summary className="w-fit cursor-pointer rounded py-1.5 font-medium focus-visible:outline-2 focus-visible:outline-ring">Connection details</summary>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <ConnectionPill state={health.connection} />
          {health.consequence && <span>{health.detail}</span>}
        </div>
        <dl className="mt-3 grid gap-x-6 gap-y-1 text-xs text-ink-3 sm:grid-cols-2">
          <div className="flex gap-2">
            <dt>Worker heartbeat</dt>
            <dd className="vh-tnum text-ink-2">
              {health.heartbeatAtMs === null ? "never" : formatInstant(health.heartbeatAtMs, tz)}
            </dd>
          </div>
          <div className="flex gap-2">
            <dt>Last successful reminder check</dt>
            <dd className="vh-tnum text-ink-2">
              {health.lastReminderCheckAtMs === null ? "not recorded" : formatInstant(health.lastReminderCheckAtMs, tz)}
            </dd>
          </div>
          <div className="flex gap-2">
            <dt>Home Assistant last OK</dt>
            <dd className="vh-tnum text-ink-2">
              {health.lastOkAtMs === null ? "never" : formatInstant(health.lastOkAtMs, tz)}
            </dd>
          </div>
          {health.lastError !== null ? (
            <div className="flex gap-2 sm:col-span-2">
              <dt>Last error</dt>
              <dd className="font-mono text-ink-2">{health.lastError}</dd>
            </div>
          ) : null}
        </dl>
      </details>
    </section>
  );
}
