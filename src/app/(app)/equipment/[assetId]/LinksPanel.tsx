"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { AddLinkDialog } from "./AddLinkDialog";
import { Link2, Link2Off, Wand2 } from "lucide-react";
import type { HaLinkRole } from "@/db/schema";
import { Badge, Button, Dialog, IconButton } from "@/ui";
import { HA_LINK_ROLE_LABEL, LINK_STATE_META } from "@/features/assets/labels";
import type { RelinkSuggestion } from "@/features/assets/haLink";
import { useAction } from "@/features/settings/actionClient";
import {
  relinkHa,
  setHaLinkState,
  unlinkHa,
} from "@/server/actions/assets/haLinks";

export interface LinkRow {
  id: string;
  linkKind: "device" | "entity";
  role: HaLinkRole;
  linkState: keyof typeof LINK_STATE_META;
  entityId: string | null;
  entityName: string | null;
  entityIdSnapshot: string | null;
  haDeviceName: string | null;
  haEntityRegistryId: string | null;
  state: string | null;
  unitOfMeasurement: string | null;
  notes: string | null;
}

/**
 * The Home Assistant links of one unit, with the buttons that repair them.
 *
 * The state badges are the point. `renamed` is not an error — every link stores the registry id,
 * so a rename in HA breaks nothing and only the label we cached is stale. `missing` *is* an error,
 * and it is the only state a relink can fix. Making those two look the same would train people to
 * ignore both.
 */
export function LinksPanel({
  assetId,
  links,
  suggestions,
  accountId,
}: {
  assetId: string;
  links: readonly LinkRow[];
  suggestions: readonly RelinkSuggestion[];
  accountId: string;
}) {
  return (
    <div className="flex flex-col gap-4">
      {links.length === 0 ? (
        <p className="text-sm leading-6 text-ink-2">
          Link a reading or control from Home Assistant to see it on this equipment.
        </p>
      ) : (
        <ul className="flex list-none flex-col divide-y divide-line">
          {links.map((link) => {
            const meta = LINK_STATE_META[link.linkState];
            // Every row's buttons otherwise read as the same three names to a screen reader, so a
            // links list is an undifferentiated "Retire this link, Remove this link, Retire this
            // link…". The entity id is what tells them apart on screen too.
            const subject =
              link.entityId ?? link.entityIdSnapshot ?? link.haDeviceName ?? "this link";
            const suggestion = suggestions.find((entry) => entry.linkId === link.id);
            return (
              <li key={link.id} className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="neutral" size="sm">
                    {HA_LINK_ROLE_LABEL[link.role]}
                  </Badge>
                  {link.entityName && link.entityName !== subject && <span className="text-sm font-medium [overflow-wrap:anywhere]">{link.entityName}</span>}
                  <span className="font-mono text-sm text-ink [overflow-wrap:anywhere]">
                    {link.entityId ?? link.entityIdSnapshot ?? link.haDeviceName ?? "—"}
                  </span>
                  {link.linkKind === "device" ? (
                    <Badge tone="neutral" size="sm">
                      Whole device
                    </Badge>
                  ) : null}
                  <Badge tone={meta.tone} size="sm">
                    {meta.label}
                  </Badge>
                  {link.state === null ? (
                    <span className="text-xs text-ink-3">no reading cached</span>
                  ) : (
                    <span className="vh-tnum text-xs text-ink-2">
                      {link.state}
                      {link.unitOfMeasurement === null ? "" : ` ${link.unitOfMeasurement}`}
                    </span>
                  )}
                  <span className="ml-auto flex items-center gap-1">
                    {link.linkState === "active" ? (
                      <SetStateButton
                        assetId={assetId}
                        linkId={link.id}
                        linkState="retired"
                        label={`Retire ${subject}`}
                      />
                    ) : link.linkState === "retired" ? (
                      <SetStateButton
                        assetId={assetId}
                        linkId={link.id}
                        linkState="active"
                        label={`Bring ${subject} back`}
                      />
                    ) : null}
                    <UnlinkButton assetId={assetId} linkId={link.id} subject={subject} />
                  </span>
                </div>

                <p className="max-w-prose text-xs leading-5 text-ink-3">{meta.explanation}</p>

                {link.entityIdSnapshot !== null &&
                link.entityId !== null &&
                link.entityIdSnapshot !== link.entityId ? (
                  <p className="text-xs leading-5 text-ink-3">
                    It was <span className="font-mono">{link.entityIdSnapshot}</span> when the link
                    was made.
                  </p>
                ) : null}

                {suggestion === undefined ? null : (
                  <RelinkRow assetId={assetId} suggestion={suggestion} />
                )}

                {link.notes === null ? null : (
                  <p className="text-xs leading-5 text-ink-3">{link.notes}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <AddLinkDialog key={accountId + ":" + assetId} assetId={assetId} accountId={accountId} links={links} />
      </div>
    </div>
  );
}

function RelinkRow({
  assetId,
  suggestion,
}: {
  assetId: string;
  suggestion: RelinkSuggestion;
}) {
  const router = useRouter();
  const call = useAction(relinkHa, {
    successTitle: "Link repaired",
    onSuccess: () => router.refresh(),
  });

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-line bg-surface-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Wand2 aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
        <span className="text-sm font-medium text-ink">
          Repoint at <span className="font-mono">{suggestion.entityId}</span>
        </span>
        <Badge tone={suggestion.confidence === "exact" ? "ok" : "neutral"} size="sm">
          {suggestion.confidence === "exact" ? "Almost certainly the same" : "Worth checking"}
        </Badge>
        <span className="ml-auto">
          <Button
            variant="secondary"
            size="sm"
            loading={call.pending}
            onClick={() =>
              call.run({ assetId, linkId: suggestion.linkId, registryId: suggestion.registryId })
            }
          >
            Repoint
          </Button>
        </span>
      </div>
      <p className="max-w-prose text-xs leading-5 text-ink-2">{suggestion.reason}</p>
      <p className="max-w-prose text-xs leading-5 text-ink-3">
        Nothing does this automatically: repointing claims two registry entries are the same
        physical device, and only you can say that.
      </p>
      {call.error === null ? null : (
        <p role="alert" className="text-xs font-medium text-overdue">
          {call.error}
        </p>
      )}
    </div>
  );
}

function SetStateButton({
  assetId,
  linkId,
  linkState,
  label,
}: {
  assetId: string;
  linkId: string;
  linkState: "active" | "retired";
  label: string;
}) {
  const router = useRouter();
  const call = useAction(setHaLinkState, { onSuccess: () => router.refresh() });
  return (
    <IconButton
      label={label}
      variant="ghost"
      size="sm"
      loading={call.pending}
      icon={
        linkState === "retired" ? (
          <Link2Off aria-hidden="true" />
        ) : (
          <Link2 aria-hidden="true" />
        )
      }
      onClick={() => call.run({ assetId, linkId, linkState })}
    />
  );
}

function UnlinkButton({
  assetId,
  linkId,
  subject,
}: {
  assetId: string;
  linkId: string;
  /** The entity this link points at, so one row's Remove is distinguishable from the next. */
  subject: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const call = useAction(unlinkHa, {
    successTitle: "Link removed",
    onSuccess: () => {
      setOpen(false);
      router.refresh();
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      trigger={
        <IconButton
          label={`Remove the link to ${subject}`}
          variant="ghost"
          size="sm"
          icon={<Link2Off aria-hidden="true" />}
        />
      }
      title="Remove this link?"
      description="Use this for a link created by mistake. To stop using a link that was once right, retire it instead — that keeps the record of what was connected."
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={call.pending}
            onClick={() => call.run({ assetId, linkId })}
          >
            Remove it
          </Button>
        </>
      }
    >
      <p className="text-sm leading-6 text-ink-2">
        The removal itself is recorded in the audit trail, so the fact that a link once existed is
        not lost — only the link.
      </p>
      {call.error === null ? null : (
        <p role="alert" className="mt-3 text-sm font-medium text-overdue">
          {call.error}
        </p>
      )}
    </Dialog>
  );
}
