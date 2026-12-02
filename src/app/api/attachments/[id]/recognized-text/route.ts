import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db/client";
import { attachment } from "@/db/schema/attachments";
import { HttpError, authed, badRequest, notFound } from "@/server/api/handler";
import { recognizeAttachmentText } from "@/server/documents/recognition";

const input = z.strictObject({
  expectedAccountId: z.string().min(1).max(200),
  page: z.number().int().min(1).max(10_000).nullable(),
});
type Context = { params: Promise<{ id: string }> };

export const POST = authed<Context>(async (session, request, context) => {
  const values = input.parse(await request.json().catch(() => { throw badRequest(); }));
  if (values.expectedAccountId !== session.user.id) throw new HttpError(403, "recognition_account_changed");
  const { id } = await context.params;
  const row = getDb().db.select().from(attachment).where(eq(attachment.id, id)).get();
  if (!row) throw notFound();
  const text = await recognizeAttachmentText(row, values.page);
  return Response.json({ text }, { headers: { "Cache-Control": "private, no-store" } });
});
