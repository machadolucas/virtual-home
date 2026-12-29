"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { getDb, writeTx } from "@/db/client";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { changeHaReview } from "@/server/services/haReview";
export const setHaIgnored = action(z.object({ targets: z.array(z.object({ kind: z.enum(["device", "entity"]), registryId: z.string().min(1).max(300) })).min(1).max(1000), ignored: z.boolean(), accountId: z.string().min(1).optional() }), (input, session) => {
  if (input.accountId && input.accountId !== session.user.id) throw new HttpError(409, "ha_link_account_changed");
  const targets = writeTx(getDb().db, tx => changeHaReview(tx, session.user.id, input.targets, input.ignored));
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant"); revalidatePath("/equipment");
  return { targets, ignored: input.ignored };
});
