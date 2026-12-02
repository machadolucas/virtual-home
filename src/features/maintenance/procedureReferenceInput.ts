import type { FrozenReference } from "@/server/queries/maintenance/task";

export interface EditorReference {
  kind: "manual" | "page" | "url" | "video" | "datasheet";
  label: string;
  url: string;
  manualName: string;
  pageFrom: string;
  pageTo: string;
  attachmentId: string | null;
  attachmentName?: string | null;
}

export function procedureReferenceEditorValue(reference: FrozenReference): EditorReference {
  return {
    kind: reference.kind,
    label: reference.label,
    url: reference.url ?? "",
    manualName: reference.manualName ?? "",
    pageFrom: reference.pageFrom === null ? "" : String(reference.pageFrom),
    pageTo: reference.pageTo === null ? "" : String(reference.pageTo),
    attachmentId: reference.attachmentId,
    attachmentName: reference.attachmentName,
  };
}

export function procedureReferenceInput(references: readonly EditorReference[]) {
  return references
    .map((reference) => ({
      kind: reference.kind,
      label: reference.label.trim() || (reference.attachmentId ? reference.attachmentName?.slice(0, 200) : "") || "",
      url: reference.url.trim() || null,
      manualName: reference.manualName.trim() || null,
      pageFrom: reference.pageFrom.trim() === "" ? null : Number(reference.pageFrom),
      pageTo: reference.pageTo.trim() === "" ? null : Number(reference.pageTo),
      attachmentId: reference.attachmentId,
    })).filter(reference => reference.label !== "");
}
