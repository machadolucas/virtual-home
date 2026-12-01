import { getDb } from "@/db/client";
import { authed } from "@/server/api/handler";
import { serviceRecordTargets } from "@/server/documents/service";
import { NO_STORE } from "@/server/house-model/http";

export const GET = authed(async () =>
  Response.json(serviceRecordTargets(getDb().db), { headers: NO_STORE })
);
