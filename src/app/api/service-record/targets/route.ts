import { getDb } from "@/db/client";
import { authed } from "@/server/api/handler";
import { serviceRecordTargets } from "@/server/documents/service";
import { NO_STORE } from "@/server/house-model/http";

export const GET = authed(async session =>
  Response.json({ ...serviceRecordTargets(getDb().db), accountId: session.user.id }, { headers: NO_STORE })
);
