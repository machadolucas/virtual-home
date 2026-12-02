/**
 * POST /api/upload — the only way a file enters the data directory.
 *
 * `req.formData()` buffers the parts in memory, which is acceptable *because* the cap is 25 MiB and
 * this app has two users on a LAN; the point that matters is that the cap is enforced on the
 * **actual** size (`storeUpload` counts bytes as it stages) and not only on the client's
 * `Content-Length`, which is checked first purely to reject an obvious flood cheaply.
 *
 * Everything else — type sniffing, GPS stripping, dedupe, derivatives — lives in
 * `src/server/files/store.ts`, so this handler stays a thin, auditable boundary.
 */
import { Readable } from "node:stream";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { authed, badRequest, HttpError } from "@/server/api/handler";
import { loadEnv } from "@/env";
import { SniffError } from "@/server/files/sniff";
import { storeUpload, UploadError } from "@/server/files/store";
import { ImageError } from "@/server/files/images";
import { getDb, writeTx, type Db } from "@/db/client";
import { NotFoundError } from "@/domain/errors";
import { ASSET_DOCUMENT_ROLES } from "@/features/assets/labels";
import { linkEquipmentAttachment } from "@/server/files/linkEquipmentAttachment";
import { auditDocument, fileHouseUpload, markDocumentManual } from "@/server/documents/service";
import { ATTACHMENT_KINDS } from "@/db/schema";

export const dynamic = "force-dynamic";

/** Room for the multipart envelope (boundaries, part headers) on top of the file itself. */
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

/** The wrappers only surface `error` + `details`, so a human-readable reason travels in details. */
const explained = (status: number, code: string, message: string): HttpError =>
  new HttpError(status, code, message, { message });

const tooLarge = (message: string): HttpError => explained(413, "upload_too_large", message);

const fields = z.object({
  kind: z.enum(ATTACHMENT_KINDS).optional(),
  caption: z.string().trim().max(500).optional(),
  filing: z.literal("house").optional(),
  equipment: z.object({ id: z.string().min(1).max(200), role: z.enum(ASSET_DOCUMENT_ROLES) }).optional(),
});

export const POST = authed(async (session, req) => {
  const expectedAccount = req.headers.get("x-vh-photo-account");
  if (expectedAccount !== null && expectedAccount !== session.user.id) {
    throw new HttpError(403, "photo_account_changed");
  }
  const equipmentAccount = req.headers.get("x-vh-equipment-account");
  if (equipmentAccount !== null && equipmentAccount !== session.user.id) {
    throw explained(403, "equipment_account_changed", "Sign back into the account that selected this equipment.");
  }
  const houseDocumentAccount = req.headers.get("x-vh-house-document-account");
  if (houseDocumentAccount !== null && houseDocumentAccount !== session.user.id) {
    throw explained(403, "house_document_account_changed", "Sign back into the account that selected these documents.");
  }
  const maxBytes = loadEnv().VH_UPLOAD_MAX_BYTES;

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes + MULTIPART_OVERHEAD_BYTES) {
    throw tooLarge(`The request is larger than the ${maxBytes}-byte upload limit.`);
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw badRequest("invalid_multipart");
  }

  const file = form.get("file");
  if (!(file instanceof File)) throw badRequest("missing_file");
  // A second, cheap rejection before any bytes are staged. `storeUpload` still counts.
  if (file.size > maxBytes) {
    throw tooLarge(`That file is larger than the ${maxBytes}-byte upload limit.`);
  }

  const equipmentId = form.getAll("equipmentId");
  const equipmentRole = form.getAll("equipmentRole");
  const hasEquipment = equipmentId.length > 0 || equipmentRole.length > 0;
  if (hasEquipment && (equipmentId.length !== 1 || equipmentRole.length !== 1)) throw badRequest("invalid_equipment_destination");
  const parsed = fields.parse({
    kind: form.get("kind") ?? undefined,
    caption: form.get("caption") ?? undefined,
    filing: form.get("filing") ?? undefined,
    equipment: hasEquipment ? { id: equipmentId[0], role: equipmentRole[0] } : undefined,
  });

  let equipmentMissing = false;
  function fileOnEquipment(tx: Db, attachmentId: string) {
    if (!parsed.equipment) return;
    try {
      linkEquipmentAttachment(tx, session, { assetId: parsed.equipment.id, attachmentId, role: parsed.equipment.role });
    } catch (error) {
      // The unit may have been removed while the file was being transferred. Keep the saved original.
      if (!(error instanceof NotFoundError && error.entity === "asset")) throw error;
      equipmentMissing = true;
    }
  }
  try {
    const stored = await storeUpload({
      stream: Readable.fromWeb(file.stream() as Parameters<typeof Readable.fromWeb>[0]),
      origName: file.name,
      uploadedBy: session.user.id,
      kind: parsed.kind,
      caption: parsed.caption,
      fileInHouseDocuments: parsed.filing === "house",
      onRegistered: (tx, row) => {
        if (parsed.filing === "house") auditDocument(tx, session.user.id, "attachment", row.id, "created");
        fileOnEquipment(tx, row.id);
      },
      maxBytes,
    });
    const row = stored.deduped && (parsed.kind === "manual" || parsed.filing === "house" || parsed.equipment)
      ? writeTx(getDb().db, tx => {
        const file = parsed.kind === "manual" ? markDocumentManual(tx, session.user.id, stored.row.id) : stored.row;
        fileOnEquipment(tx, file.id);
        return parsed.filing === "house" ? fileHouseUpload(tx, session.user.id, file.id) : file;
      }) : stored.row;
    if (parsed.equipment && !equipmentMissing) {
      revalidatePath(`/equipment/${parsed.equipment.id}`);
      revalidatePath(`/documents/${row.id}`);
    }
    return Response.json(
      {
        id: row.id,
        kind: row.kind,
        mime: row.mime,
        byteSize: row.byteSize,
        width: row.width,
        height: row.height,
        hasWebCopy: row.hasWebCopy,
        originalFilename: row.originalFilename,
        ...(parsed.filing === "house" && { title: row.caption || row.originalFilename }),
        deduped: stored.deduped,
        ...(parsed.equipment && { equipmentFiling: equipmentMissing ? "equipment_missing" : "linked" }),
        /** True when the stored original may still carry EXIF the UI should warn about. */
        privateMetadataRetained: stored.exif?.residual ?? false,
        url: `/api/attachments/${row.id}`,
      },
      { status: stored.deduped ? 200 : 201, headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (err) {
    if (err instanceof UploadError) throw explained(err.status, err.code, err.message);
    // 415: the bytes are not one of the six allow-listed types (or are a PDF with active content).
    if (err instanceof SniffError) throw explained(415, err.reason, err.message);
    // A HEIC nobody on this machine can decode is the user's problem to fix, not a server error.
    if (err instanceof ImageError) throw explained(415, err.code, err.message);
    throw err;
  }
});
