import "server-only";
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { attachment } from "@/db/schema/attachments";
import { HttpError, badRequest, notFound } from "@/server/api/handler";
import { attachmentPath } from "@/server/files/store";

const binariesDir = process.env.VH_DIST_DIR === ".next-e2e" ? "native-e2e" : "native";
const binary = path.resolve(process.cwd(), "dist", binariesDir, "document-ocr");
const command = promisify(execFile);

export function hasLocalRecognition(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    accessSync(binary, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function nativeRecognition(file: string, page: number | null): Promise<string> {
  try {
    const { stdout } = await command(binary, [page === null ? "photo" : String(page), file], {
      encoding: "utf8", maxBuffer: 150_000, timeout: 65_000, killSignal: "SIGKILL",
    });
    return stdout;
  } catch (error) {
    // execFile errors can include the source path and subprocess output. Return only public codes.
    const { code, killed, signal } = error as { code?: string | number; killed?: boolean; signal?: string };
    if (killed && signal === "SIGKILL") throw new HttpError(504, "recognition_timeout");
    if (code === 5) throw new HttpError(422, "recognition_text_limit");
    if (code === 7) throw new HttpError(422, "recognition_image_limit");
    if (code === "ENOENT" || code === "EACCES") throw new HttpError(503, "recognition_unavailable");
    throw new HttpError(422, "recognition_unreadable");
  }
}

type ReadPage = typeof nativeRecognition;

/** One running recognition per process. Other pages can be retried without queuing work on the mini. */
export function createPageReader(recognize: ReadPage) {
  const cache = new Map<string, string>();
  let active: { key: string; result: Promise<string> } | null = null;
  return function read(key: string, file: string, page: number | null): Promise<string> {
    const cached = cache.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    if (active) {
      if (active.key === key) return active.result;
      throw new HttpError(409, "recognition_busy");
    }
    const result = recognize(file, page).then(text => {
      if (text.length > 32_000) throw new HttpError(422, "recognition_text_limit");
      cache.set(key, text);
      if (cache.size > 16) cache.delete(cache.keys().next().value!);
      return text;
    }).finally(() => { active = null; });
    active = { key, result };
    return result;
  };
}

const readPage = createPageReader(nativeRecognition);

export function recognizeAttachmentText(row: typeof attachment.$inferSelect, page: number | null) {
  const pdf = row.mime === "application/pdf";
  if ((pdf && page === null) || (!pdf && (page !== null || !row.mime.startsWith("image/")))) {
    throw badRequest("invalid_recognition_source");
  }
  if (!hasLocalRecognition()) throw new HttpError(503, "recognition_unavailable");
  const variant = !pdf && row.hasWebCopy ? "web" : "orig";
  const file = attachmentPath(row, variant);
  if (!file) throw notFound();
  return readPage(`${row.sha256}:${variant}:${page ?? "photo"}`, file, page);
}
