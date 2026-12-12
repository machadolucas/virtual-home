"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { reviewPowerReadings, reconnectPowerReadings } from "@/server/actions/assets/haLinks";
import { Button, toast } from "@/ui";

type Review = Extract<Awaited<ReturnType<typeof reviewPowerReadings>>, { ok: true }>["data"];
const signIn = "Sign back into the account that opened this review.";
const changed = "These connections changed. Check the latest suggestions before reconnecting.";

/** An inline review, independent of any editor open behind the bell. In particular,
 * never mark a household draft saved when a notification is handled. */
export function PowerReadingReview({ alertIds, disabled, refresh, children }: {
  alertIds: string[]; disabled: boolean; refresh: () => void; children: ReactNode;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const stale = review && !uncertain && !busy && JSON.stringify(alertIds) !== JSON.stringify(review.alertIds);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const focusRequested = useRef(false);
  useEffect(() => {
    if (!focusRequested.current || busy) return;
    focusRequested.current = false;
    // The trigger is replaced in place. Keep keyboard navigation here unless the
    // person already moved elsewhere while the server was looking up the readings.
    const active = document.activeElement;
    if (active && active !== document.body && active !== trigger.current && !panel.current?.contains(active)) return;
    if (!review) trigger.current?.focus();
    else panel.current?.querySelector<HTMLElement>("input:enabled, button:enabled")?.focus();
  }, [busy, review]);

  async function load() {
    focusRequested.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await reviewPowerReadings({ alertIds });
      if (!result.ok) {
        setError(result.error === "unauthorized" ? signIn : "Could not look up readings. Try again.");
        return;
      }
      setReview(result.data);
      setSelected([]);
    } catch {
      setError("Could not reach Virtual Home. Check the connection and try again.");
    } finally { setBusy(false); }
  }

  async function save() {
    if (!review || !selected.length || busy) return;
    focusRequested.current = true;
    setBusy(true);
    setError(null);
    const { alertIds, requestId, expectedAccountId, reviewKey } = review;
    try {
      const result = await reconnectPowerReadings({ alertIds, requestId, expectedAccountId, reviewKey, selected });
      if (!result.ok && result.error === "internal") throw new Error();
      if (!result.ok) {
        const account = result.error === "unauthorized" || result.error === "ha_link_account_changed";
        setError(account ? signIn : changed);
        if (!account || !uncertain) { setReview(null); setUncertain(false); }
        refresh();
        return;
      }
      setReview(null);
      setUncertain(false);
      toast({ title: result.data.count === 1 ? "Power reading reconnected" : `${result.data.count} power readings reconnected`, tone: "success" });
      window.dispatchEvent(new Event("vh:notifications"));
      refresh();
    } catch {
      setUncertain(true);
      setError("The reply was interrupted. Confirm the same selection to check what saved.");
    } finally { setBusy(false); }
  }

  if (!review) return <>
    {!!alertIds.length && <Button ref={trigger} className="mt-2" size="sm" variant="primary" loading={busy} disabled={disabled}
      onClick={() => void load()}>Review power readings</Button>}
    {error && <p role="alert" className="mt-2 text-sm text-overdue">{error}</p>}
    {children}
  </>;

  return <section ref={panel} aria-label="Suggested power readings" className="mt-3 space-y-2 text-sm">
    {stale ? <p role="status">{changed}</p> : review.choices.length === 0 ?
      <p role="status">No single match on the same device. Open a missing connection to check other readings.</p> :
      <>
        <p>Choose the readings you recognise. Each suggestion measures power on the same device as the missing reading.</p>
        <fieldset disabled={busy || uncertain} className="space-y-2">
          <legend className="sr-only">Choose readings to reconnect</legend>
          {review.choices.map(choice => {
            const checked = selected.includes(choice.alertId);
            return <label key={choice.alertId} className={`flex scroll-my-16 cursor-pointer items-start gap-2 rounded-lg border p-3 focus-within:ring-2 focus-within:ring-accent/50 ${checked ? "border-accent bg-accent-soft" : "border-line bg-surface"}`}>
              <input type="checkbox" className="mt-0.5 size-4 shrink-0 scroll-my-20" checked={checked}
                onChange={() => setSelected(checked ? selected.filter(id => id !== choice.alertId) : [...selected, choice.alertId])} />
              <span className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                <strong className="block">{[choice.equipment, choice.room].filter(Boolean).join(" · ")}</strong>
                <span className="block text-xs text-ink-3">Previous · {choice.previous}</span>
                <span className="block font-medium">Use {choice.label}</span>
                {choice.proposed !== choice.label && <span className="block text-xs">{choice.proposed}</span>}
                <span className="block text-xs text-ink-2">{choice.context}</span>
              </span>
            </label>;
          })}
        </fieldset>
        {review.choices.length < alertIds.length && <p className="text-xs text-ink-2">{review.limited ?
          "Checking up to eight connections at once. Open any other connection to review it separately." :
          "Open the other missing connections individually to review them."}</p>}
      </>}
    <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-line bg-paper py-2">
      {error && <p role="alert" className="w-full text-overdue">{error}</p>}
      {stale && !!alertIds.length && <Button size="sm" loading={busy} disabled={disabled} onClick={() => void load()}>Refresh suggestions</Button>}
      {!stale && !!review.choices.length && <Button variant="primary" size="sm" loading={busy}
        disabled={!selected.length || (disabled && !uncertain)} onClick={() => void save()}>
        {uncertain ? "Confirm reconnection" : selected.length ? `Reconnect ${selected.length} reading${selected.length === 1 ? "" : "s"}` : "Reconnect selected"}
      </Button>}
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
        focusRequested.current = true;
        setReview(null); setError(null); setUncertain(false);
        if (uncertain) refresh();
      }}>{uncertain || !review.choices.length || stale ? "Close review" : "Cancel"}</Button>
    </div>
  </section>;
}
