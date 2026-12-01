import Link from "next/link";
import { ExternalLink, FileText } from "lucide-react";
import { DocumentLink } from "@/features/documents/DocumentViewer";
import type { FrozenChecklistItem, FrozenProcedure, FrozenReference } from "@/server/queries/maintenance/task";
import { buttonClasses } from "@/ui";

function externalLink(value: string | null): string | null {
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

export function ProcedureReferenceList({ references }: { references: readonly FrozenReference[] }) {
  return (
    <ul className="divide-y divide-line">
      {references.map((reference) => {
        const url = externalLink(reference.url);
        return (
          <li key={reference.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm text-ink">
            <span className="min-w-0 break-words">
              {reference.label}
              {reference.manualName === null ? "" : ` — ${reference.manualName}`}
              {reference.pageFrom === null
                ? ""
                : `, p. ${reference.pageFrom}${reference.pageTo === null ? "" : `–${reference.pageTo}`}`}
            </span>
            {reference.attachmentId || url ? (
              <span className="flex flex-wrap items-center gap-2">
                {reference.attachmentId ? (
                  <DocumentLink document={{ id: reference.attachmentId }} page={reference.pageFrom} className={buttonClasses({ variant: "ghost", size: "sm" })}>
                    <FileText aria-hidden="true" className="size-3.5" />
                    Open file <span className="sr-only">for {reference.label}</span>
                  </DocumentLink>
                ) : null}
                {url ? (
                  <a href={url} rel="noreferrer noopener" target="_blank" className={buttonClasses({ variant: "ghost", size: "sm" })}>
                    <ExternalLink aria-hidden="true" className="size-3.5" />
                    Open link <span className="sr-only">for {reference.label}</span>
                  </a>
                ) : null}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function ProcedureEquipmentNotes({ notes }: { notes: FrozenProcedure["equipmentNotes"] }) {
  return (
    <ul className="mt-1 flex flex-col gap-2 text-sm text-ink-2">
      {notes.map((note) => (
        <li key={note.id}>
          {note.assetId ? (
            <Link href={`/equipment/${note.assetId}`} className="text-accent-text underline">
              {note.assetName ?? "Equipment"}
            </Link>
          ) : null}
          {note.assetModelName ? <span>{note.assetId ? " · " : ""}{note.assetModelName}</span> : null}
          {(note.assetId || note.assetModelName) && " · "}
          <span className="whitespace-pre-wrap">{note.note}</span>
        </li>
      ))}
    </ul>
  );
}

const CHECK_VALUE_LABEL: Record<NonNullable<FrozenChecklistItem["requiresValue"]>, string> = {
  number: "Measurement",
  text: "Note",
  photo: "Photo",
};

export function ProcedureReadChecklist({ items }: { items: readonly FrozenChecklistItem[] }) {
  return (
    <ul className="mt-1 list-disc space-y-1 pl-5 text-ink-2">
      {items.map((item) => (
        <li key={item.id}>
          {item.text}
          {item.requiresValue ? (
            <span className="text-xs text-ink-3">
              {" · "}{CHECK_VALUE_LABEL[item.requiresValue]}{item.requiresValue === "number" && item.unit ? ` (${item.unit})` : ""}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
