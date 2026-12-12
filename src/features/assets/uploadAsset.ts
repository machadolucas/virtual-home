import { HOUSE_DOCUMENT_TYPES, type HouseDocumentType } from "@/domain/houseDocuments";
import type { AssetDocumentRole } from "./labels";

export interface UploadedFile {
  id: string;
  originalFilename: string;
  title: string;
  houseDocumentType?: HouseDocumentType;
  deduped?: boolean;
  byteSize: number;
  width: number | null;
  height: number | null;
}

interface UploadOptions {
  kind?: "photo" | "pdf" | "manual" | "video" | "other";
  equipment?: { assetId: string; role: AssetDocumentRole; accountId: string };
  houseFiling?: { accountId: string; type: HouseDocumentType };
  documentAccountId?: string;
  signal?: AbortSignal;
}

type UploadResult =
  | { ok: true; file: UploadedFile; equipmentMissing: boolean }
  | { ok: false; status: number; unconfirmed: boolean; message: string };

export async function uploadAsset(file: File, { kind, equipment, houseFiling, documentAccountId, signal }: UploadOptions): Promise<UploadResult> {
  const body = new FormData();
  const headers = new Headers();
  body.set("file", file);
  if (kind) body.set("kind", kind);
  if (documentAccountId) headers.set("x-vh-document-account", documentAccountId);
  if (houseFiling) {
    body.set("filing", "house");
    body.set("houseDocumentType", houseFiling.type);
    headers.set("x-vh-house-document-account", houseFiling.accountId);
  }
  if (equipment) {
    body.set("equipmentId", equipment.assetId);
    body.set("equipmentRole", equipment.role);
    headers.set("x-vh-equipment-account", equipment.accountId);
  }
  try {
    const response = await fetch("/api/upload", { method: "POST", body, headers, signal });
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) return {
      ok: false, status: response.status, unconfirmed: response.status >= 500 || response.status === 408,
      message: readUploadMessage(payload) ?? `Upload failed (${response.status}).`,
    };
    const uploaded = readUploadedFile(payload);
    if (uploaded) return { ok: true, file: uploaded,
      equipmentMissing: !!equipment && (payload as { equipmentFiling?: string }).equipmentFiling !== "linked" };
  } catch {
    // The server might have stored the bytes before the response was interrupted.
  }
  return { ok: false, status: 0, unconfirmed: true, message: "The upload could not be confirmed." };
}

function readUploadMessage(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const details = (payload as { details?: unknown }).details;
  if (typeof details === "object" && details !== null) {
    const message = (details as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  const error = (payload as { error?: unknown }).error;
  return typeof error === "string" ? error : null;
}

function readUploadedFile(payload: unknown): UploadedFile | null {
  if (typeof payload !== "object" || payload === null) return null;
  const row = payload as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return null;
  const originalFilename = typeof row.originalFilename === "string" ? row.originalFilename : "file";
  return {
    id: row.id,
    ...(row.deduped === true ? { deduped: true } : {}),
    originalFilename,
    houseDocumentType: HOUSE_DOCUMENT_TYPES.find(type => type === row.houseDocumentType),
    title: typeof row.title === "string" && row.title ? row.title : originalFilename,
    byteSize: typeof row.byteSize === "number" ? row.byteSize : 0,
    width: typeof row.width === "number" ? row.width : null,
    height: typeof row.height === "number" ? row.height : null,
  };
}
