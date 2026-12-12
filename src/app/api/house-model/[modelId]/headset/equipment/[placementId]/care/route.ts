import { revalidatePath } from "next/cache";
import { loadEnv } from "@/env";
import { systemClock } from "@/domain/time";
import { careProgress, saveCareProgress } from "@/server/operations/maintenance/nativeCare";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { attachment } from "@/db/schema";
import { requireFreshSession } from "@/server/auth/session";
import { recognizeAttachmentText } from "@/server/documents/recognition";
import { getDb, readTx } from "@/db/client";
import { headsetId } from "@/house/xr/headsetTasksTypes";
import { authed, badRequest, HttpError } from "@/server/api/handler";
import { currentPackageForRequest, NO_STORE } from "@/server/house-model/http";
import { manifestIndexOf } from "@/server/house-model/package";
import { careRequest, equipmentCareForHeadset } from "@/server/queries/maintenance/headsetCare";

type Ctx = { params: Promise<{ modelId: string; placementId: string }> };

async function readContext(req: Request, ctx: Ctx) {
  const { modelId, placementId } = await ctx.params;
  const query = new URL(req.url).searchParams;
  if (new Set(query.keys()).size !== query.size) throw badRequest("duplicate_care_parameter");
  const input = careRequest.parse(Object.fromEntries(query));
  const pkg = await currentPackageForRequest(modelId);
  return { input, index: manifestIndexOf(pkg), fingerprint: pkg.fingerprint, id: headsetId.parse(placementId) };
}

function reply(payload: unknown) {
  // A clipped instruction could lose a warning or a required step.
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 512 * 1024) throw new HttpError(413, "care_too_large");
  return new Response(body, { headers: { ...NO_STORE, "Content-Type": "application/json" } });
}

/** Read-only, requested on inspection. Never preload household paperwork with the model. */
export const GET = authed<Ctx>(async (session, req, ctx) => {
  const { index, fingerprint, id, input } = await readContext(req, ctx);
  return reply(readTx(getDb().db, db => equipmentCareForHeadset(db, index, fingerprint, session.user.id, id, input)));
});

async function readBody(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader || request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw badRequest("care_json_required");
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, "care_too_large");
    }
    chunks.push(next.value);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw badRequest(); }
  return body;
}

/** One explicit request per image or blank page. The shared macOS reader runs
 * outside SQLite. Check the session and filing again before returning its result. */
export const POST = authed<Ctx>(async (session, req, ctx) => {
  z.strictObject({ recognize: z.literal(true) }).parse(await readBody(req, 128));
  const { index, fingerprint, id, input } = await readContext(req, ctx);
  if (!("manual" in input)) throw badRequest("manual_required");
  const lookup = () => readTx(getDb().db, db => {
    const result = equipmentCareForHeadset(db, index, fingerprint, session.user.id, id, input);
    if (!("manual" in result) || !result.manual.canRecognize) throw new HttpError(409, "recognition_unavailable");
    const file = db.select().from(attachment).where(eq(attachment.id, input.manual)).get()!;
    return { result, file };
  });
  const { file } = lookup();
  const text = await recognizeAttachmentText(file, file.mime === "application/pdf" ? input.page : null);
  const current = await requireFreshSession({ disableRefresh: true });
  if (current.user.id !== session.user.id) throw new HttpError(403, "recognition_account_changed");
  const fresh = lookup();
  if (fresh.file.sha256 !== file.sha256) throw new HttpError(409, "manual_changed");
  return reply({ ...fresh.result, manual: { ...fresh.result.manual, text, canRecognize: false, recognized: true } });
});

/** A controller tap records progress only. Completion, materials and recorded
 * evidence are deliberately outside this operation. */
export const PATCH = authed<Ctx>(async (session, req, ctx) => {
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (origin !== new URL(loadEnv().VH_BASE_URL).origin || (site && site !== "same-origin" && site !== "none"))
    throw new HttpError(403, "invalid_origin");
  const change = careProgress.parse(await readBody(req, 1024));
  const { index, fingerprint, id, input } = await readContext(req, ctx);
  if (!("task" in input)) throw badRequest("task_required");
  const current = await requireFreshSession({ disableRefresh: true });
  if (current.user.id !== session.user.id) throw new HttpError(403, "progress_account_changed");
  const result = saveCareProgress(getDb().db, index, fingerprint, current.user.id, id, input, change, systemClock);
  revalidatePath(`/tasks/${input.task}`);
  revalidatePath("/today");
  return reply(result);
});
