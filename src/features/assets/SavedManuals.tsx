"use client";

import { createContext, useContext, useId, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { DocumentLink } from "@/features/documents/DocumentViewer";
import { useAction } from "@/features/settings/actionClient";
import { formatBytes } from "@/features/settings/format";
import { fileSharedManual } from "@/server/actions/manualSharing";
import type { manualsForModel, ShareManualInput } from "@/server/documents/manualSharing";
import { Button, toast } from "@/ui";

type Manual = ReturnType<typeof manualsForModel>[number];
type Submission = { manual: Manual; request: ShareManualInput };
const Suggestions = createContext<ReactNode>(null);

export function SavedManuals() {
  return useContext(Suggestions);
}

// Keep a single submitted request above the tabs. Switching from Overview to
// Documents after an interrupted reply must still confirm that exact filing.
export function SavedManualsProvider({ accountId, assetId, manuals, children }: {
  accountId: string; assetId: string; manuals: Manual[]; children: ReactNode;
}) {
  const router = useRouter();
  const [submitted, setSubmitted] = useState<Submission | null>(null);
  const [stale, setStale] = useState(false);
  const save = useAction(async (input: ShareManualInput) => {
    const result = await fileSharedManual(input);
    if (!result.ok && (result.error === "manual_matches_changed" || result.error === "manual_request_changed")) setStale(true);
    return result;
  }, {
    showErrorToast: false,
    messages: {
      filing_account_changed: "Sign back into the account that opened this equipment.",
      manual_matches_changed: "The manual or equipment changed. Check the latest matches.",
      manual_request_changed: "This request was already used. Check the latest matches.",
      internal: "The save could not be confirmed. Retry to check the original link.",
    },
    onSuccess: ({ links }) => {
      setSubmitted(null);
      const current = links.some(link => link.entityId === assetId && link.role === "manual");
      toast({ title: current ? "Manual linked to this equipment" : "The filing changed after saving. Check Documents.",
        tone: current ? "success" : "warning" });
      router.refresh();
    },
  });
  function submit(manual: Manual) {
    if (save.pending || stale) return;
    const next = submitted ?? { manual, request: {
      fileId: manual.id, sourceLinkId: manual.sourceLinkId, expectedAccountId: accountId, requestId: save.idempotencyKey,
      targets: [{ assetId, reviewHash: manual.reviewHash }],
    } };
    setSubmitted(next);
    save.run(next.request);
  }
  const choices = submitted ? [submitted.manual] : manuals;
  const suggestions = choices.length ? (
    <section aria-label="Manuals for this model" className="mb-3 rounded-lg border border-line bg-surface-2 px-3 text-sm [overflow-wrap:anywhere]">
      <h3 className="pt-3 font-medium">Already saved for this model</h3>
      <p className="text-xs leading-5 text-ink-2">Preview a file or link it here. Each unit keeps its own reminders.</p>
      <ul className="max-h-72 divide-y divide-line overflow-y-auto">
        {choices.map(manual => <ManualRow key={manual.id} manual={manual} assetId={assetId}
          confirming={!!submitted} pending={save.pending} onUse={stale ? null : () => submit(manual)} />)}
      </ul>
      {save.error && <div className="space-y-2 pb-3">
        <p role="alert" className="text-overdue">{save.error}</p>
        <Button size="sm" disabled={save.pending} onClick={() => {
          setSubmitted(null); setStale(false); save.reset(); router.refresh();
        }}>Refresh matches</Button>
      </div>}
    </section>
  ) : null;
  return <Suggestions.Provider value={suggestions}>{children}</Suggestions.Provider>;
}

function ManualRow({ manual, assetId, confirming, pending, onUse }: {
  manual: Manual; assetId: string; confirming: boolean; pending: boolean; onUse: (() => void) | null;
}) {
  const label = useId();
  return <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
    <div id={label} className="min-w-0 grow basis-56">
      <DocumentLink document={manual} equipmentId={assetId}
        className="inline-flex min-h-11 max-w-full items-center text-accent-text underline underline-offset-2 md:min-h-8" />
      <p className="text-xs leading-5 text-ink-2">
        Used by {manual.sourceName} · {manual.sourceDetail}
        {manual.caption && manual.caption !== manual.originalFilename && <> · {manual.originalFilename}</>} · {formatBytes(manual.byteSize)}
      </p>
    </div>
    {onUse && <Button size="sm" loading={pending} aria-describedby={label} onClick={onUse}>
      {confirming ? "Confirm manual link" : "Use this manual"}
    </Button>}
  </li>;
}
