import Link from "next/link";
import { useRef, useState } from "react";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { useAction } from "@/features/settings/actionClient";
import { reviewImportedEquipment } from "@/server/actions/ha/import";
import { Button } from "@/ui";
import { AddToSystemDialog, type SystemReceipt } from "../../equipment/AddToSystemDialog";
import { CheckReadings } from "../../equipment/CheckReadings";
import type { ImportProgress } from "./importBatch";
import type { BrowserDevice } from "./RegistryBrowser";

/** Present a separate, optional grouping review for the exact completed batch. */
export function ImportedSystem({ accountId, result, current, filtering, onVisit }: {
  accountId: string;
  result: ImportProgress;
  current: Map<string, BrowserDevice>;
  filtering: boolean;
  onVisit?: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [saved, setSaved] = useState<SystemReceipt | null>(null);
  const review = useAction(reviewImportedEquipment, {
    showErrorToast: false,
    messages: {
      ha_import_unavailable: "Some imported connections changed or the import expired. Check the units in Equipment.",
      ha_link_account_changed: "Return to the account that imported this equipment.",
    },
  });
  const count = result.created + (result.linked ?? 0);
  if (!count || result.remaining.length || result.uncertain) return null;
  const receipts = result.confirmed ?? [];
  const expectedImport = { accountId, requestIds: receipts.map(chunk => chunk.requestId), expectedCount: count };
  if (saved) return <div role="status" className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm">
    <span className="[overflow-wrap:anywhere]">{saved.addedCount ? `Added ${saved.addedCount} to` : "Already in"} {saved.name}.</span>
    <Link href={`/equipment/systems?system=${encodeURIComponent(saved.systemId)}`}
      className="inline-flex min-h-11 items-center text-accent-text underline underline-offset-4 md:min-h-8">View system</Link>
    <CheckReadings scope={expectedImport} disabled={filtering} onVisit={onVisit} />
  </div>;
  const references = new Map(receipts.flatMap(chunk => chunk.devices.map(row => [row.deviceId, row.reference] as const)));
  const data = review.data;
  const mismatch = data && (data.rows.length !== count || data.rows.some(row => !references.has(row.deviceId)));
  const equipment = <Link href="/equipment" className="inline-flex min-h-11 items-center text-sm text-accent-text underline md:min-h-8">Open Equipment</Link>;
  if (count > SYSTEM_MEMBER_LIMIT || references.size !== count || mismatch) return <div className="text-sm">
    {count > SYSTEM_MEMBER_LIMIT ? `Select up to ${SYSTEM_MEMBER_LIMIT} units at a time to group them. `
      : "Check the imported units before grouping them. "}{equipment}
  </div>;

  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of data?.rows ?? []) {
    const key = row.name.trim().toLowerCase();
    if (names.has(key)) duplicates.add(key);
    names.add(key);
  }
  return <>
    <Button ref={trigger} size="sm" className="min-h-11 md:min-h-9" disabled={filtering}
      loading={review.pending} onClick={() => review.run(expectedImport)}>
      Add {count} to system
    </Button>
    <CheckReadings scope={expectedImport} disabled={filtering || review.pending} onVisit={onVisit} />
    {review.error && <p role="alert" className="basis-full text-sm text-overdue">
      {review.unconfirmed ? "Couldn’t load the review. Try again." : review.error} {equipment}
    </p>}
    {data && !filtering && <AddToSystemDialog returnFocusRef={trigger} onCancel={review.reset} onSaved={setSaved}
      review={{
        accountId, expectedImport, systems: data.systems,
        rows: data.rows.map(({ deviceId, ...row }) => ({
          ...row, hidden: !current.has(deviceId),
          reference: duplicates.has(row.name.trim().toLowerCase()) ? references.get(deviceId) : undefined,
        })),
      }} />}
  </>;
}
