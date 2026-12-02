"use client";

import { DocumentLink, DocumentThumbnail } from "@/features/documents/DocumentViewer";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import {
  PROJECT_ATTACHMENT_ROLES,
  PROJECT_ATTACHMENT_ROLE_HELP as ROLE_HELP,
  PROJECT_ATTACHMENT_ROLE_LABEL as ROLE_LABEL,
  type ProjectAttachmentRole as Role,
} from "@/features/projects/labels";
import {
  addProjectAttachment,
  removeProjectAttachment,
} from "@/server/actions/infrastructure/projects";
import { useAction } from "@/features/settings/actionClient";
import type { ProjectAttachmentView } from "@/server/queries/infrastructure/projects";
import { Button, Field, Panel, Select } from "@/ui";

/**
 * Before/after photos and documents.
 *
 * Uploading and linking are two steps on purpose. `POST /api/upload` owns the file: it sniffs the
 * real type (never trusting the client), strips GPS from photos, dedupes by hash and writes outside
 * `public/`. This component only says what the file *is to this project* — and unlinking here
 * never deletes the file, because the same photo may also be a nameplate shot on a piece of
 * equipment.
 */
export function ProjectFiles({
  projectId,
  attachments,
  managing,
  onDone,
}: {
  projectId: string;
  attachments: readonly ProjectAttachmentView[];
  managing: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [role, setRole] = useState<Role>("before");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const attach = useAction(addProjectAttachment, {
    successTitle: "File attached",
    onSuccess: () => router.refresh(),
  });
  const detach = useAction(removeProjectAttachment, {
    successTitle: "File detached",
    onSuccess: () => router.refresh(),
  });

  const upload = async (file: File): Promise<void> => {
    setUploadError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.set("file", file);
      const res = await fetch("/api/upload", {
        method: "POST",
        body: form,
        credentials: "same-origin",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          details?: { message?: string };
          error?: string;
        };
        setUploadError(body.details?.message ?? body.error ?? `Upload failed (${res.status}).`);
        return;
      }
      const stored = (await res.json()) as { id: string };
      attach.run({ projectId, attachmentId: stored.id, role });
    } catch {
      setUploadError("The upload did not reach the server. Nothing was attached.");
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  if (!managing && attachments.length === 0) return null;

  const groups = [
    ...PROJECT_ATTACHMENT_ROLES.map((role) => ({
      role, label: ROLE_LABEL[role], files: attachments.filter((file) => file.role === role),
    })),
    {
      role: null, label: "Other files",
      files: attachments.filter((file) => !PROJECT_ATTACHMENT_ROLES.some((role) => role === file.role)),
    },
  ];

  return (
    <Panel title="Photos and documents" footer={(uploadError ?? attach.error) && (
      <span role="alert" className="text-overdue">{uploadError ?? attach.error}</span>
    )}>
      <div className="flex flex-col gap-4">
        {managing && (
          <div data-project-editor className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Attach as" help={ROLE_HELP[role]}>
                {({ id }) => (
                  <Select id={id} value={role} disabled={uploading || attach.pending}
                    onValueChange={(v) => setRole(v as Role)}
                    options={PROJECT_ATTACHMENT_ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }))}
                  />
                )}
              </Field>
              <Field label="File" help="Choose a photo, PDF or scan to attach it.">
                {({ id }) => (
                  <input id={id} ref={inputRef} type="file" disabled={uploading || attach.pending}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void upload(file);
                    }}
                    className="block w-full text-sm file:mr-3 file:min-h-9 file:rounded-md file:border file:border-line file:bg-surface-2 file:px-3 file:text-sm"
                  />
                )}
              </Field>
            </div>
            <Button variant="ghost" size="sm" disabled={uploading || attach.pending} onClick={() => {
              setUploadError(null);
              attach.reset();
              onDone();
            }}>Done attaching</Button>
          </div>
        )}
        {groups.filter((group) => group.files.length > 0).map((group) => (
          <section key={group.label} className="flex flex-col gap-2">
            <h3 className="text-xs font-medium uppercase tracking-wide text-ink-3">{group.label}</h3>
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {group.files.map((file) => {
                const role = group.role;
                const doc = { id: file.attachmentId, originalFilename: file.originalFilename, caption: file.caption, mime: file.mime };
                return (
                  <li key={file.linkId} className="flex min-w-0 flex-col gap-1">
                    <DocumentLink document={doc} className="block rounded-md border border-line p-2 text-sm text-accent-text hover:underline">
                      {file.mime.startsWith("image/") ? (
                        // eslint-disable-next-line @next/next/no-img-element -- private authenticated route
                        <img src={`/api/attachments/${encodeURIComponent(file.attachmentId)}${file.hasWebCopy ? "?v=thumb" : ""}`} alt="" loading="lazy"
                          className="aspect-[4/3] w-full rounded-sm object-cover" />
                      ) : <DocumentThumbnail document={doc} />}
                      <span className="mt-1 block break-words">{file.caption || file.originalFilename}</span>
                      {file.caption && file.caption !== file.originalFilename && (
                        <span className="block break-words text-xs text-ink-3">{file.originalFilename}</span>
                      )}
                    </DocumentLink>
                    {managing && role && (
                      <Button size="sm" variant="ghost" loading={detach.pending} onClick={() =>
                        detach.run({ projectId, attachmentId: file.attachmentId, role })
                      }>Remove</Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </Panel>
  );
}
