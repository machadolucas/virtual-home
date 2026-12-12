"use server";

import { revalidatePath } from "next/cache";
import { getDb, readTx, writeTx } from "@/db/client";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { manualMatches, manualMatchesInput, shareManual, shareManualInput } from "@/server/documents/manualSharing";

export const readManualMatches = action(manualMatchesInput, (input, session) => {
  if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  return readTx(getDb().db, db => manualMatches(db, input.fileId));
});

export const fileSharedManual = action(shareManualInput, (input, session) => {
  if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  const result = writeTx(getDb().db, tx => shareManual(tx, session.user.id, input));
  revalidatePath("/documents", "layout");
  for (const id of result.ids) revalidatePath("/equipment/" + id);
  return result;
});
