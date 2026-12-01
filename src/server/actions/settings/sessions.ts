"use server";

import { revalidatePath } from "next/cache";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { getDb, writeTx } from "@/db/client";
import { session } from "@/db/schema";
import { freshAction } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { auditMember } from "@/server/services/members";

export const revokeSignedInDevice = freshAction(z.object({ deviceSessionId: z.string().min(1).max(200) }), (input, actor) => {
  if (input.deviceSessionId === actor.session.id) {
    throw new HttpError(409, "current_device", "Use the account menu to sign out this device.");
  }
  writeTx(getDb().db, (tx) => {
    const removed = tx.delete(session).where(and(
      eq(session.id, input.deviceSessionId), eq(session.userId, actor.user.id), isNull(session.impersonatedBy),
    )).run();
    if (removed.changes) auditMember(tx, actor.user.id, actor.user.id, "device_session_revoked", "Signed out another device");
  });
  revalidatePath("/settings/security");
  return {};
});
