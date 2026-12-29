"use server";

import { getDb, readTx } from "@/db/client";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { checkAdoptionRoom } from "@/server/queries/ha/adoptionRooms";
import { previewAdoptionRoomInput } from "./schemas";

export const previewAdoptionRoom = action(previewAdoptionRoomInput, async (input, session) => {
  if (input.accountId !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const result = readTx(getDb().db, tx => checkAdoptionRoom(tx, input.placement, input.devices));
  if (!result) throw new HttpError(409, "ha_import_changed");
  return result;
});
