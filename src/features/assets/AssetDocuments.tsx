"use client";

import { DocumentLink, DocumentThumbnail } from "@/features/documents/DocumentViewer";
/**
 * Manuals, nameplates and other documents on the equipment page's "Manuals & documents" panel.
 *
 * Private PDFs and images render in the app, with lazy thumbnails and a full viewer.
 */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, FileText, Trash2, Upload } from "lucide-react";
import { Button, Dialog, IconButton } from "@/ui";
import { useAction } from "@/features/settings/actionClient";
import { unlinkAssetAttachment } from "@/server/actions/assets/attachments";
import { formatBytes } from "@/features/settings/format";
import {
  ASSET_ATTACHMENT_ROLE_LABEL,
  ASSET_DOCUMENT_ROLES,
  type AssetDocumentRole,
} from "./labels";
import { EquipmentFileType } from "./EquipmentFileType";
import { AssetUploader } from "./AssetUploader";
import { LinkSavedFile } from "./LinkSavedFile";

export interface AssetDocument {
  linkId: string;
  id: string;
  originalFilename: string;
  mime: string;
  hasWebCopy: boolean;
  caption: string | null;
  byteSize: number;
  role: string | null;
}

function isDocumentRole(value: string | null): value is (typeof ASSET_DOCUMENT_ROLES)[number] {
  return value !== null && (ASSET_DOCUMENT_ROLES as readonly string[]).includes(value);
}

export function AssetDocuments({
  assetId,
  accountId,
  documents,
}: {
  assetId: string;
  accountId: string;
  documents: readonly AssetDocument[];
}) {
  const router = useRouter();
  const [role, setRole] = useState<AssetDocumentRole>("document");
  const [uploading, setUploading] = useState(false);
  const [lastUpload, setLastUpload] = useState<string | null>(null);
  const attached = lastUpload ? documents.find(doc => doc.id === lastUpload) : undefined;
  const [linkingSaved, setLinkingSaved] = useState(false);
  const [removing, setRemoving] = useState<AssetDocument | null>(null);

  const unlink = useAction(unlinkAssetAttachment, {
    successTitle: "File removed. The file itself is kept.",
    onSuccess: () => {
      setRemoving(null);
      router.refresh();
    },
  });

  return (
    <div className="flex flex-col gap-3">
      {documents.length === 0 ? (
        <p className="text-sm leading-6 text-ink-2">
          Nothing attached. The manual and a photo of the nameplate are the two that save the most
          time later.
        </p>
      ) : (
        <ul className="flex list-none flex-col divide-y divide-line">
          {documents.map((doc) => (
            <li key={doc.linkId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
              <FileText aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
              <DocumentLink document={doc} equipmentId={assetId} gallery={[...documents]}
                className="text-sm font-medium text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
              >
                <span className="mb-2 block w-40"><DocumentThumbnail document={doc} /></span>
                {doc.caption ?? doc.originalFilename}
              </DocumentLink>
              {isDocumentRole(doc.role) ? (
                <span className="text-xs text-ink-3">{ASSET_ATTACHMENT_ROLE_LABEL[doc.role]}</span>
              ) : null}
              <span className="vh-tnum text-xs text-ink-3">{formatBytes(doc.byteSize)}</span>
              <span className="ml-auto">
                <IconButton
                  label={`Remove ${doc.caption ?? doc.originalFilename}`}
                  size="sm"
                  variant="ghost"
                  icon={<Trash2 aria-hidden="true" />}
                  onClick={() => setRemoving(doc)}
                />
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className={linkingSaved ? "hidden" : "flex flex-wrap items-end gap-2"}>
        <EquipmentFileType value={role} onChange={setRole} disabled={uploading} />
        <AssetUploader
          accept="application/pdf,image/*"
          label={role === "manual" ? "Add manual" : role === "nameplate" ? "Add nameplate" : "Upload a file"}
          icon={<Upload aria-hidden="true" />}
          inputLabel="Choose a manual, nameplate photo or other document"
          equipment={{ assetId, role, accountId }}
          onUploadStateChange={busy => {
            if (busy) setLastUpload(null);
            setUploading(busy);
          }}
          onUploaded={file => { setLastUpload(file.id); router.refresh(); }}
        />
        <p role="status" aria-atomic="true" className="flex w-full items-start gap-1.5 text-sm text-ink-2 empty:hidden">
          {attached && <>
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent-text" />
            <span className="min-w-0 [overflow-wrap:anywhere]">Attached {attached.caption ?? attached.originalFilename}</span>
          </>}
        </p>
      </div>

      <LinkSavedFile assetId={assetId} open={linkingSaved} onOpenChange={setLinkingSaved} />

      {removing === null ? null : (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setRemoving(null);
          }}
          size="sm"
          title="Remove this file?"
          description="The file itself is kept — only its link to this unit is removed."
          footer={
            <>
              <Button variant="ghost" onClick={() => setRemoving(null)} disabled={unlink.pending}>
                Keep it
              </Button>
              <Button
                variant="danger"
                loading={unlink.pending}
                onClick={() => unlink.run({ assetId, attachmentId: removing.id, linkId: removing.linkId })}
              >
                Remove it
              </Button>
            </>
          }
        >
          {unlink.error === null ? null : (
            <p role="alert" className="text-sm font-medium text-overdue">
              {unlink.error}
            </p>
          )}
        </Dialog>
      )}
    </div>
  );
}
