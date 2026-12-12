"use client";
import type { Route } from "next";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bell, TriangleAlert } from "lucide-react";
import { Badge, Button, IconButton, Sheet } from "@/ui";
import { formatInstant } from "@/features/maintenance/dueDate";
import { acknowledgeAlert } from "@/server/actions/settings/household";
import { subscribeHouseholdActivity } from "@/features/events/householdActivity";
import { PowerReadingReview } from "./PowerReadingReview";
import type { NotificationSnapshot } from "@/server/queries/notifications";

const REQUEST_TIMEOUT_MS = 10_000;

function useNotifications(page: number, includeAcknowledged: boolean, limit: number, bell = false) {
  const requestKey = `${page}:${includeAcknowledged}:${limit}`;
  const [result, setResult] = useState<{ key: string; data: NotificationSnapshot } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const retry = useRef<() => void>(() => {});

  useEffect(() => {
    const query = new URLSearchParams({ bell: bell ? "1" : "0", page: String(page), limit: String(limit), includeAcknowledged: includeAcknowledged ? "1" : "0" });
    let request: { controller: AbortController; timeout: ReturnType<typeof setTimeout>; manual: boolean } | undefined;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let queued = false;
    const visible = () => document.visibilityState === "visible";
    const available = () => visible() && navigator.onLine;
    const clearScheduled = () => {
      clearTimeout(scheduled);
      scheduled = undefined;
    };
    const suspend = () => {
      clearScheduled();
      queued = false;
      if (!request) return;
      clearTimeout(request.timeout);
      request.controller.abort();
      request = undefined;
    };
    const refresh = (reason: "automatic" | "invalidation" | "manual" = "automatic") => {
      const manual = reason === "manual";
      // A browser's offline hint does not establish that the home server is unreachable.
      if (!visible() || (!manual && !navigator.onLine)) return;
      if (request) {
        queued ||= reason === "invalidation";
        return;
      }
      const controller = new AbortController();
      const finish = (data?: NotificationSnapshot) => {
        if (request?.controller !== controller) return;
        clearTimeout(request.timeout);
        request = undefined;
        setRefreshingKey(null);
        if (data) {
          setResult({ key: requestKey, data });
          setFailedKey(null);
        } else setFailedKey(requestKey);
        if (queued) {
          queued = false;
          refresh();
        }
      };
      const timeout = setTimeout(() => {
        controller.abort();
        finish();
      }, REQUEST_TIMEOUT_MS);
      request = { controller, timeout, manual };
      setRefreshingKey(requestKey);
      void (async () => {
        try {
          const response = await fetch(`/api/notifications?${query}`, { cache: "no-store", signal: controller.signal });
          if (!response.ok) throw new Error("unavailable");
          finish(await response.json() as NotificationSnapshot);
        } catch { finish(); }
      })();
    };
    const syncAvailability = () => {
      if (available()) {
        refresh();
      } else if (!visible() || !request?.manual) {
        suspend();
        setRefreshingKey(null);
        if (visible()) setFailedKey(requestKey);
      }
    };
    const automatic = () => refresh();
    const schedule = () => {
      if (!available() || scheduled !== undefined) return;
      scheduled = setTimeout(() => {
        scheduled = undefined;
        refresh("invalidation");
      }, 1000);
    };
    retry.current = () => refresh("manual");
    syncAvailability();
    const interval = setInterval(automatic, 30000);
    const unsubscribe = subscribeHouseholdActivity(schedule);
    document.addEventListener("visibilitychange", syncAvailability);
    window.addEventListener("focus", automatic);
    window.addEventListener("pageshow", syncAvailability);
    window.addEventListener("online", syncAvailability);
    window.addEventListener("offline", syncAvailability);
    window.addEventListener("vh:notifications", schedule);
    return () => {
      retry.current = () => {};
      suspend();
      clearInterval(interval);
      unsubscribe();
      document.removeEventListener("visibilitychange", syncAvailability);
      window.removeEventListener("focus", automatic);
      window.removeEventListener("pageshow", syncAvailability);
      window.removeEventListener("online", syncAvailability);
      window.removeEventListener("offline", syncAvailability);
      window.removeEventListener("vh:notifications", schedule);
    };
  }, [page, includeAcknowledged, limit, requestKey, bell]);
  return {
    data: result?.key === requestKey ? result.data : null,
    error: failedKey === requestKey,
    refreshing: refreshingKey === requestKey,
    retry: () => retry.current(),
  };
}

export function NotificationBell() {
  const [showSeen, setShowSeen] = useState(false);
  const notifications = useNotifications(1, showSeen, 8, true);
  const { data, error } = notifications;
  const [open, setOpen] = useState(false);
  return <>
    <div className="relative"><IconButton label={`Notifications${data && data.unseen + data.pending ? `, ${data.unseen + data.pending} unseen` : ""}${error ? ", unavailable" : ""}`} icon={<Bell />} onClick={() => setOpen(true)} size="sm" />
      {data && data.unseen + data.pending > 0 ? <span className="pointer-events-none absolute -right-1 -top-1 min-w-4 rounded-full bg-overdue px-1 text-center text-[10px] font-semibold text-white">{data.unseen + data.pending > 99 ? "99+" : data.unseen + data.pending}</span> : data?.liveIssue || error ? <span className="pointer-events-none absolute right-0 top-0 size-2 rounded-full bg-due" /> : null}
    </div>
    <Sheet open={open} onOpenChange={setOpen} side="right" title="Notifications" description="Problems that need attention. Seen does not mean resolved." footer={<Link href={showSeen ? "/notifications?includeAcknowledged=1" : "/notifications"} onClick={() => setOpen(false)}>View all notifications</Link>}>
      <NotificationList {...notifications} includeAcknowledged={showSeen} onIncludeChange={setShowSeen} compact onNavigate={() => setOpen(false)} />
    </Sheet>
  </>;
}
export function NotificationsPageContent({ includeAcknowledged }: { includeAcknowledged: boolean }) {
  const [page, setPage] = useState(1);
  const notifications = useNotifications(page, includeAcknowledged, 50, !includeAcknowledged);
  return <NotificationList {...notifications} includeAcknowledged={includeAcknowledged} onPageChange={setPage} />;
}
function NotificationList({ data, error, refreshing, retry, includeAcknowledged, onIncludeChange, compact = false, onNavigate, onPageChange }: {
  data: NotificationSnapshot | null; error: boolean; refreshing: boolean; retry: () => void; includeAcknowledged: boolean;
  onIncludeChange?: (value: boolean) => void; compact?: boolean; onNavigate?: () => void;
  onPageChange?: (page: number) => void;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const alerts = data?.alerts ?? [];
  const grouped = new Map<string, typeof alerts>();
  for (const alert of alerts) {
    const key = alert.groupSize > 1 ? `equipment:${alert.linkedAssetId}` : `alert:${alert.id}`;
    const group = grouped.get(key);
    if (group) group.push(alert);
    else grouped.set(key, [alert]);
  }
  const groups = [...grouped.values()];
  async function markSeen(key: string, input: { alertId: string } | { assetId: string; alertIds: string[] } | { routineConnections: true; alertIds: string[]; page?: number }) {
    if (pending !== null) return;
    setPending(key);
    setFailure(null);
    try {
      const result = await acknowledgeAlert(input);
      if (result.ok) window.dispatchEvent(new Event("vh:notifications"));
      else if (result.error === "alert_group_changed") {
        setFailure("These connections changed. Review the refreshed list.");
        retry();
      } else setFailure("Could not mark as seen. Try again.");
    } catch {
      setFailure("Could not mark as seen. Try again.");
    } finally {
      setPending(null);
    }
  }
  const renderAlert = (alert: NotificationSnapshot["alerts"][number]) => <li key={alert.id} className="space-y-2 py-3">
      <div className="flex items-start gap-2"><Badge tone={alert.severity === "error" ? "overdue" : alert.severity === "warning" ? "due" : "neutral"}>{alert.severity}</Badge><Link href={(alert.href) as Route} onClick={onNavigate} className="min-w-0 font-medium text-ink [overflow-wrap:anywhere] underline decoration-line underline-offset-4">{alert.title}</Link></div>
      {alert.body ? <p className="whitespace-pre-wrap break-words text-sm text-ink-2">{alert.body}</p> : null}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3"><time dateTime={new Date(alert.lastSeenAtMs).toISOString()}>Last observed {formatInstant(alert.lastSeenAtMs, data!.timezone)}</time>
        {alert.acknowledgedAtMs !== null ? <span>Seen by {alert.acknowledgedByName ?? "a household member"}</span> : (
          <Button variant="secondary" size="sm" disabled={pending !== null} loading={pending === alert.id}
            onClick={() => void markSeen(alert.id, { alertId: alert.id })}>Mark seen</Button>
        )}
      </div>
    </li>;
  const renderGroup = (group: typeof alerts) => {
    const first = group[0]!;
    if (group.length === 1 && (first.connectionUnits ?? 0) <= 1) return renderAlert(first);
    const assetId = first.linkedAssetId;
    const alertIds = group.filter(alert => alert.acknowledgedAtMs === null).map(alert => alert.id);
    const groupKey = `equipment:${assetId}`;
    return <li key={first.linkedAssetId} className="py-2">
      <details>
        <summary className="cursor-pointer rounded-md py-2 font-medium [overflow-wrap:anywhere]">
          {first.linkedAssetName}
          <span className="mt-1 block pl-4 text-sm font-normal text-due">{first.groupSize === 1 ? first.title.replace(`${first.linkedAssetName} · `, "") : `${first.groupSize} missing Home Assistant connections`}</span>
        </summary>
        {assetId && alertIds.length > 1 && (
          <div className="ml-4 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Button variant="secondary" size="sm" loading={pending === groupKey} disabled={pending !== null}
              onClick={() => void markSeen(groupKey, { assetId, alertIds })}>Mark {alertIds.length} as seen</Button>
            <span className="text-xs text-ink-3">Only the warnings shown here. You can still review them in All open alerts.</span>
          </div>
        )}
        <ul className="divide-y divide-line border-l-2 border-line pl-3">{group.map(renderAlert)}</ul>
        {first.groupSize > group.length && <Link href="/notifications?includeAcknowledged=1" onClick={onNavigate} className="text-sm underline">See all connections in Notifications</Link>}
      </details>
    </li>;
  };
  const repairs = groups.filter(group => (group[0]?.connectionUnits ?? 0) > 1);
  const individual = groups.filter(group => (group[0]?.connectionUnits ?? 0) <= 1);
  const repairCount = repairs[0]?.[0]?.connectionUnits ?? 0;
  const routineIds = repairs.flat().map(alert => alert.id);
  const powerIds = (repairCount ? repairs.flat() : alerts).filter(alert => alert.isPowerReading).map(alert => alert.id).sort();
  const cards = individual.length + (repairCount ? 1 : 0);
  return <div className="space-y-3">
    {error ? <div className="flex flex-wrap items-center gap-2">
      <p role="status" className={refreshing ? "text-ink-2" : "text-overdue"}>{refreshing ? "Retrying notifications…" : data ? "Could not refresh notifications. Showing the last available information." : "Could not load notifications."}</p>
      <Button variant="secondary" size="sm" aria-disabled={refreshing} onClick={refreshing ? undefined : retry}>Retry notifications</Button>
    </div> : !data ? <p role="status">Loading notifications…</p> : null}
    {data && data.pending > 0 ? <Link href="/settings/ai-connections" onClick={onNavigate} className="block rounded-md border border-line bg-accent-soft p-3 font-medium">{data.pending} AI change request{data.pending === 1 ? "" : "s"} to review</Link> : null}
    {data?.liveIssue ? <Link href={(data.liveIssue.href) as Route} onClick={onNavigate} className="flex gap-2 rounded-md border border-line bg-due-soft p-3"><TriangleAlert className="size-5 shrink-0" /><span><strong>{data.liveIssue.title}</strong><span className="mt-1 block text-xs">{data.liveIssue.body}</span></span></Link> : null}
    {onIncludeChange ? (
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" checked={includeAcknowledged} onChange={(e) => onIncludeChange(e.target.checked)} />Show all open alerts
      </label>
    ) : null}
    {failure ? <p role="alert" className="text-overdue">{failure}</p> : null}
    {data && !alerts.length ? <p className="text-sm text-ink-3">{includeAcknowledged ? "No recorded alerts are open." : compact
      ? "No unseen alerts. Open the full list for previously seen alerts and background sensor reports."
      : "No unseen alerts. Choose “All open alerts” for previously seen alerts and background sensor reports."}</p> : null}
    {repairCount > 1 && <ul className="divide-y divide-line">{individual.map(renderGroup)}</ul>}
    <section aria-label={repairCount > 1 ? "Home Assistant connections" : undefined}
      className={repairCount > 1 ? "rounded-lg border border-line p-3" : "empty:hidden"}>
      {repairCount > 1 && <>
        <h3 className="font-semibold">Check connections on {repairCount} devices</h3>
        <p className="mt-1 text-sm text-ink-2">Renames update automatically. Select a device to review missing connections.</p>
      </>}
      <PowerReadingReview alertIds={powerIds} disabled={pending !== null || error} refresh={retry}>
        {!includeAcknowledged && routineIds.length > 1 && <div className="mt-2 space-y-1">
          <Button size="sm" variant="secondary" disabled={pending !== null || error} loading={pending === "connections"}
            onClick={() => void markSeen("connections", { routineConnections: true, alertIds: routineIds, page: compact ? undefined : data?.page })}>
            Mark {routineIds.length} connection warnings as seen
          </Button>
          <p className="text-xs text-ink-3">Only the warnings listed below. They stay in All open alerts until repaired.</p>
        </div>}
      </PowerReadingReview>
      {repairCount > 1 && <>
        <ul className="mt-2 divide-y divide-line">{repairs.map(renderGroup)}</ul>
        {repairCount > repairs.length && <Link href="/notifications?includeAcknowledged=1" onClick={onNavigate} className="mt-2 block text-sm underline">Show all {repairCount} devices in Notifications</Link>}
      </>}
    </section>
    {repairCount <= 1 && <ul className="divide-y divide-line">{individual.map(renderGroup)}</ul>}
    {data && !compact && onPageChange && (data.hasPrevious || data.hasNext) ? <nav aria-label="Notification pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
      <Button variant="secondary" size="sm" disabled={!data.hasPrevious} onClick={() => onPageChange(data.page - 1)}>Previous</Button>
      <span className="text-xs text-ink-3" aria-live="polite">{(data.page - 1) * data.limit + 1}–{Math.min(data.page * data.limit, data.total)} of {data.total} alerts</span>
      <Button variant="secondary" size="sm" disabled={!data.hasNext} onClick={() => onPageChange(data.page + 1)}>Next</Button>
    </nav> : null}
    {data?.hasNext && compact ? <p className="text-xs text-ink-3">{data.total - cards} more in all notifications.</p> : null}
  </div>;
}
