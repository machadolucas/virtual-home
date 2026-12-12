import "server-only";
import { and, count, isNull, eq, gt } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { mcpRequest, mcpConnection } from "@/db/schema/mcp";
import { appAlert } from "@/db/schema/inventory";
import { householdTimezone } from "./settings/household";
import { countBellGroups, openAlertFilter, readAlerts } from "./settings/system";
import { loadMaintenanceHealth } from "./maintenance/status";

export function alertHref(alert: { kind: string; entityTable?: string | null; entityId?: string | null; linkedAssetId?: string | null }): string {
  if (alert.kind === "ha_link_missing" && alert.linkedAssetId) return `/equipment/${encodeURIComponent(alert.linkedAssetId)}?tab=connections${alert.entityTable === "asset_ha_link" && alert.entityId ? `&link=${encodeURIComponent(alert.entityId)}` : ""}`;
  const routes: Record<string, string> = { asset: "/equipment/", part: "/supplies/", maintenance_occurrence: "/tasks/", maintenance_plan: "/plans/", project: "/projects/" };
  if (alert.entityTable && alert.entityId && routes[alert.entityTable]) return routes[alert.entityTable] + encodeURIComponent(alert.entityId);
  if (alert.kind === "integrity") return "/settings/system/integrity";
  if (alert.kind === "model_reconciliation") return "/settings/model";
  if (alert.kind.startsWith("ha_") || alert.kind === "stale_sensor") return "/settings/home-assistant";
  if (alert.kind === "notify_device_missing") return "/settings/users";
  return "/settings/system";
}

export function countOpenAlerts(db: Db, unseenOnly = false): number {
  return db.select({ n: count() }).from(appAlert)
    .where(openAlertFilter(unseenOnly))
    .get()?.n ?? 0;
}

export interface NotificationPageOptions {
  /** Bell uses eight; the full page uses fifty. */
  bell?: boolean;
  limit?: number;
  page?: number;
  includeAcknowledged?: boolean;
}

export function notificationSnapshot(options: NotificationPageOptions = {}) {
  const db = getDb().db;
  const nowMs = Date.now();
  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 50)));
  const includeAcknowledged = options.includeAcknowledged ?? false;
  const countItems = options.bell ? countBellGroups : countOpenAlerts;
  const total = countItems(db, !includeAcknowledged);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.max(1, Math.min(pages, Math.trunc(options.page ?? 1)));
  // Apply unseen filtering before the limit, so old unseen alerts cannot disappear behind newer seen ones.
  const alerts = readAlerts(db, limit, { offset: (page - 1) * limit, bell: options.bell, unseenOnly: !includeAcknowledged }).map((row) => ({ ...row, href: alertHref(row) }));
  const health = loadMaintenanceHealth(db, nowMs);
  const liveIssue = health.kind === "ok" ? null : { title: health.title, body: health.consequence ?? health.detail, href: health.href };
  const unseen = includeAcknowledged ? countItems(db, true) : total;
  // Household members are peers. Match the review page by counting every active connection's requests.
  const pending = db.select({ n: count() }).from(mcpRequest).innerJoin(mcpConnection, eq(mcpRequest.connectionId, mcpConnection.id)).where(and(isNull(mcpConnection.revokedAtMs), gt(mcpConnection.expiresAtMs, nowMs), eq(mcpRequest.state, "pending"), gt(mcpRequest.expiresAtMs, nowMs))).get()?.n ?? 0;
  return { alerts, unseen, pending, liveIssue, timezone: householdTimezone(db), nowMs, total, page, pages, limit, includeAcknowledged, hasPrevious: page > 1, hasNext: page < pages };
}
export type NotificationSnapshot = ReturnType<typeof notificationSnapshot>;
