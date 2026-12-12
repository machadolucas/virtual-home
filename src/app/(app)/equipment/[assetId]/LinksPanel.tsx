"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { EquipmentHaControls } from "@/features/assets/EquipmentHaControls";
import { AddLinkDialog } from "./AddLinkDialog";
import { RepairLinkDialog } from "./RepairLinkDialog";
import { Link2, Link2Off } from "lucide-react";
import type { HaLinkRole } from "@/db/schema";
import { Badge, Button, Dialog, IconButton } from "@/ui";
import { HA_LINK_ROLE_LABEL, LINK_STATE_META } from "@/features/assets/labels";
import { useAction } from "@/features/settings/actionClient";
import {
  setHaLinkState,
  unlinkHa,
} from "@/server/actions/assets/haLinks";

export interface LinkRow {
  id: string;
  linkKind: "device" | "entity";
  role: HaLinkRole;
  linkState: keyof typeof LINK_STATE_META;
  haDeviceId: string | null;
  linkStateChangedAtMs: number | null;
  entityId: string | null;
  entityName: string | null;
  entityIdSnapshot: string | null;
  haDeviceName: string | null;
  haEntityRegistryId: string | null;
  state: string | null;
  unitOfMeasurement: string | null;
  notes: string | null;
}

type ReviewedLink = { accountId: string; state: LinkRow["linkState"]; targetId: string | null; changedAtMs: number | null };
const changedMessages = { ha_repair_changed: "This connection changed. Review it again before continuing.",
  ha_link_account_changed: "Sign back into the account that opened this equipment." };

interface LinksPanelProps {
  assetId: string;
  canAdd: boolean;
  links: readonly LinkRow[];
  focusedLinkId?: string;
  accountId: string;
}

export function LinksPanel(props: LinksPanelProps) {
  return <EquipmentHaControls assetId={props.assetId} readingsAccount={props.accountId}>
    {displayed => <LinkList {...props} displayed={displayed} />}
  </EquipmentHaControls>;
}

/** Only missing links need repair. Renames follow the same registry entry. */
function LinkList({ assetId, canAdd, links, focusedLinkId, accountId, displayed }: LinksPanelProps & {
  displayed: ReadonlySet<string>;
}) {
  const ordered = focusedLinkId ? [...links.filter(link => link.id === focusedLinkId), ...links.filter(link => link.id !== focusedLinkId)] : links;
  return (
    <div className="flex flex-col gap-4">
      {links.length === 0 ? (
        <p className="text-sm leading-6 text-ink-2">
          {canAdd ? "Connect a whole device or choose one reading or control." : "No recorded connections."}
        </p>
      ) : (
        <ul className="flex list-none flex-col divide-y divide-line">
          {ordered.map((link) => {
            const meta = LINK_STATE_META[link.linkState];
            const expected = { accountId, state: link.linkState, targetId: link.haEntityRegistryId ?? link.haDeviceId, changedAtMs: link.linkStateChangedAtMs };
            // Every row's buttons otherwise read as the same three names to a screen reader, so a
            // links list is an undifferentiated "Retire this link, Remove this link, Retire this
            // link…". The entity id is what tells them apart on screen too.
            const subject = (link.linkState === "missing" ? link.entityIdSnapshot : link.entityId) ??
              link.entityIdSnapshot ?? link.haDeviceName ?? "this link";
            return (
              <li key={link.id} tabIndex={link.id === focusedLinkId ? -1 : undefined}
                data-record-initial-focus={link.id === focusedLinkId ? "" : undefined}
                className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
                {link.id === focusedLinkId && <p className="text-xs font-medium text-ink-2">Connection from this alert</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="neutral" size="sm">
                    {HA_LINK_ROLE_LABEL[link.role]}
                  </Badge>
                  {link.linkState !== "missing" && link.entityName && link.entityName !== subject && <span className="text-sm font-medium [overflow-wrap:anywhere]">{link.entityName}</span>}
                  <span className="font-mono text-sm text-ink [overflow-wrap:anywhere]">
                    {subject}
                  </span>
                  {link.linkKind === "device" ? (
                    <Badge tone="neutral" size="sm">
                      Whole device
                    </Badge>
                  ) : null}
                  <Badge tone={meta.tone} size="sm">
                    {meta.label}
                  </Badge>
                  {!link.haEntityRegistryId || displayed.has(link.haEntityRegistryId)
                    || !["active", "renamed"].includes(link.linkState) ? null : link.state === null ? (
                    <span className="text-xs text-ink-3">no reading cached</span>
                  ) : (
                    <span className="vh-tnum text-xs text-ink-2">
                      {link.state}
                      {link.unitOfMeasurement === null || link.state === "unavailable" || link.state === "unknown" ? "" : ` ${link.unitOfMeasurement}`}
                    </span>
                  )}
                  <span className="ml-auto flex items-center gap-1">
                    {link.linkState === "active" || link.linkState === "renamed" || link.linkState === "missing" ? (
                      <SetStateButton
                        assetId={assetId}
                        linkId={link.id} expected={expected}
                        linkState="retired"
                        label={`Retire ${subject}`}
                      />
                    ) : link.linkState === "retired" ? (
                      <SetStateButton
                        assetId={assetId}
                        linkId={link.id} expected={expected}
                        linkState="active"
                        label={`Bring ${subject} back`}
                      />
                    ) : null}
                    <UnlinkButton assetId={assetId} linkId={link.id} subject={subject} expected={expected} />
                  </span>
                </div>

                {link.linkState !== "active" && link.linkState !== "renamed" && (
                  <p className="max-w-prose text-xs leading-5 text-ink-3">{meta.explanation}</p>
                )}

                {link.linkState === "missing" && <div><RepairLinkDialog key={accountId + ":" + link.id}
                  assetId={assetId} accountId={accountId} linkId={link.id} subject={subject} device={link.linkKind === "device"} /></div>}

                {link.notes === null ? null : (
                  <p className="text-xs leading-5 text-ink-3">{link.notes}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {canAdd && <div className="flex flex-wrap items-center gap-2">
        <AddLinkDialog key={accountId + ":" + assetId} assetId={assetId} accountId={accountId} links={links} />
      </div>}
    </div>
  );
}

function SetStateButton({
  assetId,
  linkId, expected,
  linkState,
  label,
}: {
  assetId: string;
  linkId: string; expected: ReviewedLink;
  linkState: "active" | "retired";
  label: string;
}) {
  const router = useRouter();
  const call = useAction(setHaLinkState, { messages: changedMessages, onError: () => router.refresh(), onSuccess: () => {
    window.dispatchEvent(new Event("vh:notifications"));
    router.refresh();
  } });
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
      onClick={() => call.run({ assetId, linkId, linkState, expected })}
    />
  );
}

function UnlinkButton({
  assetId,
  linkId, expected,
  subject,
}: {
  assetId: string;
  linkId: string; expected: ReviewedLink;
  /** The entity this link points at, so one row's Remove is distinguishable from the next. */
  subject: string;
}) {
  const router = useRouter();
  const [review, setReview] = useState<{ expected: ReviewedLink; subject: string } | null>(null);
  const call = useAction(unlinkHa, {
    successTitle: "Link removed", messages: changedMessages, onError: () => router.refresh(),
    onSuccess: () => {
      setReview(null);
      window.dispatchEvent(new Event("vh:notifications"));
      router.refresh();
    },
  });

  return (
    <Dialog
      open={review !== null}
      onOpenChange={open => { if (!call.pending) { call.reset(); setReview(open ? {expected, subject} : null); } }}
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
          <Button variant="ghost" onClick={() => setReview(null)} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={call.pending}
            onClick={() => review && call.run({ assetId, linkId, expected: review.expected })}
          >
            Remove it
          </Button>
        </>
      }
    >
      <p className="text-sm leading-6 text-ink-2">
        <strong className="block [overflow-wrap:anywhere]">{review?.subject}</strong>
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
