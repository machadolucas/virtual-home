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
import { equipmentFileDraftInput } from "@/server/actions/assets/schemas";
import { saveEquipmentDraft } from "@/server/operations/assets/equipment";
import { SniffError } from "@/server/files/sniff";
import { sanitizeOrigName, storeUpload, UploadError } from "@/server/files/store";
import { ImageError } from "@/server/files/images";
import { getDb, writeTx, type Db } from "@/db/client";
import { NotFoundError } from "@/domain/errors";
import { ASSET_DOCUMENT_ROLES } from "@/features/assets/labels";
import { linkEquipmentAttachment } from "@/server/files/linkEquipmentAttachment";
import { auditDocument, fileHouseUpload, markDocumentManual } from "@/server/documents/service";
import { HOUSE_DOCUMENT_TYPES } from "@/domain/houseDocuments";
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
  houseDocumentType: z.enum(HOUSE_DOCUMENT_TYPES).optional(),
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
  const documentAccount = req.headers.get("x-vh-document-account");
  if (documentAccount !== null && documentAccount !== session.user.id) {
    throw explained(403, "document_account_changed", "Sign back into the account that selected these documents.");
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

  const newEquipment = readEquipmentDraft(form);
  if (newEquipment && (equipmentAccount !== session.user.id || newEquipment.equipment.expectedAccountId !== session.user.id)) {
    throw explained(403, "equipment_account_changed", "Sign back into the account that started this equipment record.");
  }
  const equipmentId = form.getAll("equipmentId");
  const equipmentRole = form.getAll("equipmentRole");
  const hasEquipment = equipmentId.length > 0 || equipmentRole.length > 0;
  if (hasEquipment && (equipmentId.length !== 1 || equipmentRole.length !== 1)) throw badRequest("invalid_equipment_destination");
  const filing = form.getAll("filing");
  const drawing = form.getAll("houseDocumentType");
  if (filing.length > 1 || drawing.length > 1 || (drawing.length && filing[0] !== "house")) throw badRequest("invalid_house_filing");
  if (drawing.length && !houseDocumentAccount) throw badRequest("missing_house_document_account");
  const parsed = fields.parse({
    kind: form.get("kind") ?? undefined,
    caption: form.get("caption") ?? undefined,
    filing: filing[0],
    houseDocumentType: drawing[0],
    equipment: hasEquipment ? { id: equipmentId[0], role: equipmentRole[0] } : undefined,
  });

  const filename = sanitizeOrigName(file.name);
  const creation: { result?: ReturnType<typeof saveEquipmentDraft> } = {};
  function registerDraft(tx: Db, row: { id: string; mime: string }) {
    if (!newEquipment) return;
    creation.result = saveEquipmentDraft(tx, session, newEquipment.equipment, {
      id: row.id, mime: row.mime, role: newEquipment.role, filename,
    });
  }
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
      kind: newEquipment?.role === "manual" ? "manual" : parsed.kind,
      caption: parsed.caption,
      houseDocumentType: parsed.filing === "house" ? parsed.houseDocumentType ?? "general" : undefined,
      onRegistered: (tx, row) => {
        if (parsed.filing === "house") auditDocument(tx, session.user.id, "attachment", row.id, "created");
        registerDraft(tx, row);
        fileOnEquipment(tx, row.id);
      },
      maxBytes,
    });
    if (newEquipment) {
      // Existing bytes already have a committed row, including when another upload won the SHA race.
      if (stored.deduped) writeTx(getDb().db, tx => registerDraft(tx, stored.row));
      if (!creation.result) throw new Error("Missing equipment creation result");
      const { assetId } = creation.result;
      for (const path of ["/equipment", "/equipment/systems", `/equipment/${assetId}`, "/documents", `/documents/${stored.row.id}`]) revalidatePath(path);
      return Response.json(creation.result, { status: 200, headers: { "Cache-Control": "private, no-store" } });
    }
    const row = stored.deduped && (parsed.kind === "manual" || parsed.filing === "house" || parsed.equipment)
      ? writeTx(getDb().db, tx => {
        const file = parsed.kind === "manual" ? markDocumentManual(tx, session.user.id, stored.row.id) : stored.row;
        fileOnEquipment(tx, file.id);
        return parsed.filing === "house" ? fileHouseUpload(tx, session.user.id, file.id, parsed.houseDocumentType) : file;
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
        ...((documentAccount || parsed.filing === "house") && { title: row.caption || row.originalFilename }),
        ...(parsed.filing === "house" && { houseDocumentType: row.houseDocumentType }),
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

function readEquipmentDraft(form: FormData) {
  const values = form.getAll("newEquipment");
  if (!values.length) return null;
  if (values.length !== 1 || typeof values[0] !== "string" || form.getAll("file").length !== 1 ||
      [...form.keys()].some(key => key !== "file" && key !== "newEquipment")) throw badRequest("invalid_equipment_draft");
  let raw: unknown;
  try { raw = JSON.parse(values[0]); } catch { throw badRequest("invalid_equipment_draft"); }
  const { fileRole, ...equipment } = equipmentFileDraftInput.parse(raw);
  return { equipment, role: fileRole };
}
