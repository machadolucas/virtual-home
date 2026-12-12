import { MOBILE_SERVICE_PATTERN } from "@/features/settings/notify";
import { loadEnv } from "@/env";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { writeTx, type Db } from "@/db/client";
import { integrationStatus, INTEGRATION_STATUS_HA_ID } from "@/db/schema/ha";
import { readIntegrationStatus, workerAlive } from "./status";

const mobile = z.string().regex(MOBILE_SERVICE_PATTERN).max(255);
const response = z.object({ notify: z.record(z.string().regex(/^[a-z0-9_]+$/), z.object({})) });
const snapshot = z.object({ at: z.number().int(), services: z.array(mobile).max(1024) });
export const PHONE_REFRESH_MS = 5 * 60_000;

/** Keep only mobile service keys. HA titles, descriptions and schemas never leave the worker. */
export function storePhoneServices(db: Db, raw: unknown, at: number) {
  const parsed = response.safeParse(raw);
  const services = parsed.success ? Object.keys(parsed.data.notify)
    .filter(key => key.startsWith("mobile_app_")).map(key => `notify.${key}`).sort() : null;
  const result = snapshot.safeParse({ at, services });
  const notifyDirectory = result.success ? JSON.stringify(result.data) : null;
  writeTx(db, tx => tx.update(integrationStatus).set({ notifyDirectory })
    .where(eq(integrationStatus.id, INTEGRATION_STATUS_HA_ID)).run());
}

/** Unavailable is distinct from a successful lookup with no phones. Regular heartbeats
 * cannot extend a snapshot or make one from the last connection current again. */
export function phoneServices(db: Db, now: number): string[] | null {
  const status = readIntegrationStatus(db);
  if (status?.state !== "subscribed" || !workerAlive(status, now, loadEnv().VH_WORKER_HEARTBEAT_MS)) return null;
  const row = db.select({ directory: integrationStatus.notifyDirectory }).from(integrationStatus)
    .where(eq(integrationStatus.id, INTEGRATION_STATUS_HA_ID)).get();
  if (!row?.directory) return null;
  try {
    const { at, services } = snapshot.parse(JSON.parse(row.directory));
    return at < (status.lastOkAtMs ?? 0) || at > now || now - at >= 2 * PHONE_REFRESH_MS ? null : services;
  } catch {
    return null;
  }
}
