import { getDb } from "@/db/client";
import { classifyVentilationFeedback, type VentilationFan } from "@/domain/ventilationFeedback";
import { authed } from "@/server/api/handler";
import { isHaConnected } from "@/server/ha/control";
import { readSnapshot } from "@/server/ha/stateCache";
import { readVentilationFeedback, ventilationEntities } from "@/server/ha/ventilationFeedback";
import { getCurrentPackage } from "@/server/house-model/package";
import { infrastructureSnapshot } from "@/server/queries/infrastructure/snapshot";
import { placementSnapshot } from "@/server/queries/placementSnapshot";

export const dynamic = "force-dynamic";

/** Session-bound discovery and the two independently observed channels for native viewers. */
export const GET = authed(async (session) => {
  const pkg = await getCurrentPackage();
  const db = getDb().db;
  const config = readVentilationFeedback(db);
  const sensors = ventilationEntities(db, config);
  const states = readSnapshot(db, sensors.map((sensor) => sensor.entityId));
  const now = Date.now();
  const connected = isHaConnected(db, now);
  function channel(fan: VentilationFan) {
    const sensor = sensors.find((item) => item.registryId === config[fan]);
    const row = sensor && states.find((state) => state.entityId === sensor.entityId && state.registryId === sensor.registryId);
    const unit = row?.attributes.unit_of_measurement;
    const feedback = classifyVentilationFeedback(config, fan, row && {
      state: row.state, unit: typeof unit === "string" ? unit : sensor?.unit,
      lastUpdated: row.lastUpdatedMs, lastReported: row.lastReportedMs, observedAt: row.observedAtMs,
    }, connected, now);
    const reportedAt = row?.lastReportedMs ?? row?.lastUpdatedMs;
    return { ...feedback, readingAgeMs: reportedAt == null ? null : Math.max(0, now - reportedAt) };
  }
  return Response.json({
    accountId: session.user.id,
    accountLabel: session.user.name,
    modelId: pkg?.modelId ?? null,
    fingerprint: pkg?.fingerprint ?? null,
    infrastructureRevision: pkg ? infrastructureSnapshot(db, pkg, session.user.id).infrastructureRevision : null,
    placementsRevision: pkg ? placementSnapshot(db, pkg, session.user.id).placementsRevision : null,
    fans: { supply: channel("supply"), extract: channel("extract") },
  }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
});
