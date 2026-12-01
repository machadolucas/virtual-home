import "server-only";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { workerHeartbeat } from "@/db/schema/notifications";
import { LEASE_NOTIFICATION_TICK } from "@/domain/notify/lease";
import { loadEnv } from "@/env";
import { readIntegrationStatus, workerAlive } from "@/server/ha/status";
import { connectionStateOf, type ConnectionState } from "@/ui/status";

/**
 * The banner at the top of `/today`.
 *
 * The point of reading `integration_status` **and** `worker_heartbeat` is the distinction
 * `docs/design-notes/auth-security-operations.md` §8.7 insists on: the heartbeat is bumped
 * regardless of Home Assistant's state, so a stale heartbeat means *the worker* is down — which is
 * a different sentence from "Home Assistant is unreachable", and blaming the wrong box costs an
 * hour.
 *
 * `unknown` is never rendered as healthy (CLAUDE.md rule 8 and `docs/ux.md` §5): with no rows at
 * all the banner says it does not know, not that everything is fine.
 *
 * The prose below is this banner's own — it names the box to blame, which a four-state pill cannot.
 * The `connection` field is **not** its own: it comes from `connectionStateOf`, the one mapping
 * `/settings/home-assistant` also uses, so the header pill and this banner cannot contradict each
 * other about the same row.
 */
export type MaintenanceHealthKind =
  | "worker_down"
  | "reminder_check_late"
  | "ha_auth_failed"
  | "ha_disconnected"
  | "ha_degraded"
  | "ha_connecting"
  | "ok"
  | "unknown";

export interface MaintenanceHealth {
  kind: MaintenanceHealthKind;
  /** The pill state for `ConnectionPill`. */
  connection: ConnectionState;
  title: string;
  detail: string;
  /** What is *not* happening while this state lasts. Empty when everything is running. */
  consequence: string | null;
  href: "/settings/system" | "/settings/home-assistant";
  /** Last time the worker proved it was alive, and last time HA was talking. */
  heartbeatAtMs: number | null;
  lastOkAtMs: number | null;
  /** Redacted error text from the integration, when there is one. */
  lastError: string | null;
  /** The scheduler's own last successful reminder check. */
  lastReminderCheckAtMs: number | null;
}

// Tolerate a missed check and lease recovery before reporting a late 60-second scheduler.
const REMINDER_CHECK_MAX_AGE_MS = 3 * 60_000;

const CONNECTING_WORDS = {
  connecting: "being opened",
  authenticating: "authenticating",
  syncing: "syncing the entity registry",
} as const;

export function readLastReminderCheck(db: Db): number | null {
  return db.select({ lastOkMs: workerHeartbeat.lastOkMs })
    .from(workerHeartbeat)
    .where(eq(workerHeartbeat.name, LEASE_NOTIFICATION_TICK))
    .get()?.lastOkMs ?? null;
}

export function loadMaintenanceHealth(db: Db, nowMs: number): MaintenanceHealth {
  const status = readIntegrationStatus(db);
  const lastReminderCheckAtMs = readLastReminderCheck(db);
  const periodMs = loadEnv().VH_WORKER_HEARTBEAT_MS;

  const alive = workerAlive(status, nowMs, periodMs);
  // One derivation, shared with the settings page. Every branch below reuses it rather than
  // restating a state of its own.
  const connection = connectionStateOf(status?.state ?? null, alive);

  const href: MaintenanceHealth["href"] = alive && status && status.state !== "subscribed"
    ? "/settings/home-assistant" : "/settings/system";
  const base = {
    connection,
    href,
    heartbeatAtMs: status?.heartbeatAtMs ?? null,
    lastOkAtMs: status?.lastOkAtMs ?? null,
    lastError: status?.lastError ?? null,
    lastReminderCheckAtMs,
  };

  if (status === null) {
    return {
      ...base,
      kind: "unknown",
      title: "Integration state unknown",
      detail:
        "There is no status row yet, so the app cannot say whether the background service or Home Assistant are running.",
      consequence: "Tasks still work; reminders and battery alerts may not be arriving.",
    };
  }

  if (!alive) {
    return {
      ...base,
      kind: "worker_down",
      title: "Background service not running",
      detail:
        "The worker has not reported in. This is about the worker, not about Home Assistant — the heartbeat is written whether or not Home Assistant is reachable.",
      consequence:
        "Automatic task updates and reminders may be delayed. Your tasks and due dates are still available.",
    };
  }

  switch (status.state) {
    case "subscribed":
      if (lastReminderCheckAtMs === null || lastReminderCheckAtMs > nowMs ||
          nowMs - lastReminderCheckAtMs > REMINDER_CHECK_MAX_AGE_MS) {
        return {
          ...base,
          kind: "reminder_check_late",
          title: lastReminderCheckAtMs === null ? "Reminder checks have not reported yet" : "Reminder check is late",
          detail: "The background service is connected to Home Assistant. Its scheduler has not confirmed a recent reminder check.",
          consequence: "Reminders may be delayed. You can still open and record tasks on Today.",
        };
      }
      return {
        ...base,
        kind: "ok",
        title: "Home Assistant connected",
        detail: "Reminder scheduling checked recently.",
        consequence: null,
      };
    case "degraded":
      return {
        ...base,
        kind: "ha_degraded",
        title: "Home Assistant connection is unreliable",
        detail:
          "The worker is running and reconnecting, but the link to Home Assistant is not healthy.",
        consequence: "Battery readings may be stale and reminders may be delayed. Scheduled tasks are still available.",
      };
    case "auth_failed":
      return {
        ...base,
        kind: "ha_auth_failed",
        title: "Home Assistant sign-in failed",
        detail:
          "Authentication failed, so no readings are arriving and no notifications can be sent through Home Assistant.",
        consequence: "Condition alerts will not update and reminders cannot be delivered.",
      };
    case "disconnected":
      return {
        ...base,
        kind: "ha_disconnected",
        title: "Home Assistant unreachable",
        detail: "The worker is alive but cannot reach Home Assistant.",
        consequence: "Condition alerts will not update and reminders cannot be delivered.",
      };
    case "connecting":
    case "authenticating":
    case "syncing":
      return {
        ...base,
        kind: "ha_connecting",
        title: "Connecting to Home Assistant",
        detail: `The link is ${CONNECTING_WORDS[status.state]}. Until it settles, readings are not current.`,
        consequence: "Readings may be stale and reminders may be delayed while it reconnects.",
      };
  }
}
