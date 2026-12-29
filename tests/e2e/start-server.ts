/**
 * Playwright's `webServer`: a production build of the app on a throwaway data directory.
 *
 * Everything the browser talks to here is real — a `next start` server, the real migrations, the
 * real provisioning path, the real file store. Only the *data* is synthetic: `VH_DATA_DIR` is a
 * fresh temp directory that is deleted again when this process exits, so an e2e run can never see
 * or damage the household's own database, photos or model package (AGENTS.md rule 1).
 *
 * Sequence: temp data dir → migrations → seed the two accounts through `provisioning` → install
 * the synthetic fixture model if it has been generated, register its revision and seed one
 * unplaced piece of equipment → `next build` → `next start`.
 *
 * Environment:
 *  - `VH_E2E_PORT` (default 3011) — must match `playwright.config.ts`.
 *  - `VH_E2E_SKIP_BUILD=1` — reuse an existing `.next` build instead of rebuilding. Only safe when
 *    that build is current *and* was produced with `NEXT_PUBLIC_VH_TEST_HOOK=1`, since public env
 *    vars are inlined at build time.
 *  - `VH_E2E_KEEP_DATA_DIR=1` — leave the temp data directory behind for inspection.
 *
 * Home Assistant is deliberately not configured: `HA_URL`/`HA_TOKEN` are blanked so a developer's
 * `.env.local` cannot make the e2e server talk to a real house. (Next only fills env vars that are
 * *absent* from the process environment, and an empty string counts as present.) The worker is not
 * started at all, so nothing in an e2e run has an HA connection to lose.
 */
// MUST be first: `src/server/**` guards itself with `import "server-only"`, which throws outside
// Next's react-server condition. See scripts/lib/serverOnly.ts.
import "../../scripts/lib/serverOnly";

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { E2E_HA_FIXTURE_KEYS, E2E_PLACEABLE_NAMES, E2E_RECEIPT_SHELVES, E2E_USERS } from "./fixtures";
import type { DbHandle } from "@/db/client";
import { syntheticPdf } from "../helpers/pdf";

process.env.VH_DIST_DIR = process.env.VH_DIST_DIR ?? ".next-e2e";

const PORT = Number(process.env["VH_E2E_PORT"] ?? 3011);
/**
 * The app's public origin. `localhost` because it becomes the passkey RP ID, which cannot be an IP
 * address; the server itself still binds 127.0.0.1 only (`HOST` below and `next start -H`).
 */
const BASE_URL = `http://localhost:${PORT}`;
const REPO_ROOT = path.resolve(__dirname, "../..");
const FIXTURE_MODEL_DIR = path.join(REPO_ROOT, "tests/fixtures/model/house-model");
const DATA_DIR_MODE = 0o700;
const DATA_DIR_PREFIX = "vh-e2e-";
/** Written into each data dir so a later run can tell an abandoned one from a live one. */
const PID_FILE = ".bootstrap-pid";

/** Subdirectories `src/env.ts` derives and the app expects to exist. */
const DATA_SUBDIRS = [
  "db",
  "model",
  "model-incoming",
  "attachments",
  "tmp",
  "backups/daily",
  "backups/weekly",
  "exports",
  "secrets",
  "logs",
];

function log(message: string): void {
  console.log(`[e2e] ${message}`);
}

function makeDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), DATA_DIR_PREFIX));
  fs.chmodSync(dir, DATA_DIR_MODE);
  for (const sub of DATA_SUBDIRS) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true, mode: DATA_DIR_MODE });
  }
  fs.writeFileSync(path.join(dir, PID_FILE), String(process.pid));
  return dir;
}

/**
 * Delete data directories whose owning bootstrap is no longer alive.
 *
 * The signal handlers below clean up after an ordinary shutdown, but Playwright tears its
 * `webServer` down by killing the process tree, and a SIGKILL runs no handler — so without this,
 * every e2e run would leave a copy of the seeded database in the temp directory. Liveness is read
 * from the pid file rather than from a timestamp, so a concurrent run is never touched.
 */
function sweepAbandonedDataDirs(): void {
  const root = os.tmpdir();
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(DATA_DIR_PREFIX)) continue;
    const dir = path.join(root, entry);
    try {
      const pid = Number(fs.readFileSync(path.join(dir, PID_FILE), "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        process.kill(pid, 0); // throws ESRCH when the owner is gone
        continue; // still running: leave it alone
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") continue; // alive, someone else's
    }
    fs.rmSync(dir, { recursive: true, force: true });
    log(`swept abandoned data dir ${dir}`);
  }
}

/**
 * The environment both `next build` and `next start` run with. Explicit rather than inherited:
 * an e2e run must not depend on what happens to be in the developer's `.env.local`.
 */
function serverEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    VH_DATA_DIR: dataDir,
    ...(process.env.VH_E2E_PHONE_DIRECTORY === "1" ? { VH_WORKER_HEARTBEAT_MS: "180000" } : {}),
    VH_BASE_URL: BASE_URL,
    VH_TRUSTED_ORIGINS: BASE_URL,
    VH_HOUSEHOLD_TZ: "Europe/Helsinki",
    VH_DELIVERY_TIME: "09:00",
    HOST: "127.0.0.1",
    PORT: String(PORT),
    LOG_LEVEL: "warn",
    BETTER_AUTH_SECRET: randomBytes(48).toString("base64"),
    // No Home Assistant in e2e: the worker is not started and nothing may reach a real instance.
    // An empty value is what blocks it — `src/env.ts` reads an empty `HA_URL`/`HA_TOKEN` as absent,
    // and Next only fills env vars that are *missing*, so `.env.local` cannot put a real house back.
    HA_URL: "",
    HA_TOKEN: "",
    // Inlined into the client bundle at build time; the viewer's `window.__vh` hooks need it.
    NEXT_PUBLIC_VH_TEST_HOOK: "1",
    VH_SHOW_ACCOUNT_HINTS: "true",
  };
  // `HA_WS_URL` is the exception: `src/env.ts` validates it as a URL whenever it is set *at all*,
  // so an empty string is a configuration error rather than a blank. It has to be genuinely
  // absent. Nothing derives from it unless `HA_URL` is set, and only the worker dials it.
  delete env["HA_WS_URL"];
  return env;
}

async function seed(env: NodeJS.ProcessEnv): Promise<void> {
  // Publish the environment before anything reads it: `loadEnv()` is a process-wide singleton and
  // `buildAuthOptions()` resolves the database handle eagerly.
  Object.assign(process.env, env);
  process.env["VH_ROLE"] = "cli";
  delete process.env["HA_WS_URL"];

  const { loadEnv } = await import("@/env");
  const { openDatabase, setDbForTests } = await import("@/db/client");
  const { runMigrations } = await import("@/db/migrate");
  const cfg = loadEnv("cli");

  const handle = openDatabase(cfg.dbPath);
  try {
    setDbForTests(handle);
    const { applied } = runMigrations(handle);
    log(`migrations applied: ${applied}`);

    const provisioning = await import("@/server/auth/provisioning");
    for (const user of Object.values(E2E_USERS)) {
      await provisioning.createUser({
        username: user.username,
        name: user.name,
        password: user.password,
        displayColor: user.displayColor,
      });
      log(`seeded ${user.username}`);
    }

    const { bootstrapOwner } = await import("@/server/services/members");
    const { writeTx } = await import("@/db/client");
    const ownerId = writeTx(handle.db, (tx) => bootstrapOwner(tx, E2E_USERS.lucas.username));
    log("seeded household owner");

    // Optional short suite. No live worker, phone or notification service is involved.
    if (env.VH_E2E_PHONE_DIRECTORY === "1") {
      const { writeIntegrationStatus } = await import("@/server/ha/status");
      const { storePhoneServices } = await import("@/server/ha/notifyDirectory");
      const { userNotifyDevice } = await import("@/db/schema");
      const now = Date.now();
      writeIntegrationStatus(handle, { state: "subscribed", heartbeatAtMs: now });
      const notify: Record<string, object> = {};
      writeTx(handle.db, tx => {
        for (const viewport of E2E_HA_FIXTURE_KEYS) {
          notify[`mobile_app_updated_${viewport}`] = {};
          tx.insert(userNotifyDevice).values({
            id: `old-${viewport}`, label: `Former ${viewport}`, userId: ownerId,
            notifyService: `notify.mobile_app_retired_${viewport}`, isActive: true, createdAtMs: now,
          }).run();
        }
      });
      storePhoneServices(handle.db, { notify }, now);
    }

    // The test server runs without a worker. Seed the same page cache the PDF job writes.
    const { storeUpload } = await import("@/server/files/store");
    const { attachment, documentText } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const { EXTRACTOR_VERSION } = await import("@/server/documents/text");
    const references = [
      { name: "Indicator reference.pdf", type: null, pages: ["Quick start", "Reseat the amber indicator", "Parts list"] },
      { name: "Indexed care guide.pdf", type: null, pages: [
        "Care guide", "Check the seal every year.", "Fittings", "Clean the filter every three weeks.",
        "Inspect the vent every month.", "Inspect the vent every year.", "Clean the filter every three weeks.",
      ] },
      { name: "Drawing EL-317.pdf", type: "electrical", pages: ["Cabinet legend", "Isolation\nvalve indicator wiring"] },
      { name: "Drawing PL-317.pdf", type: "plumbing", pages: ["Pipe schedule", "Details", "Isolation valve assembly"] },
    ] as const;
    for (const reference of references) {
      await storeUpload({
        buffer: syntheticPdf([...reference.pages]), origName: reference.name, uploadedBy: ownerId, kind: reference.type ? "pdf" : "manual",
        onRegistered(tx, file) {
          if (reference.type) tx.update(attachment).set({ houseDocumentType: reference.type }).where(eq(attachment.id, file.id)).run();
          tx.insert(documentText).values({
            attachmentId: file.id, sha256: file.sha256, extractorVersion: EXTRACTOR_VERSION, status: "ready",
            pagesJson: JSON.stringify(reference.pages.map((text, i) => ({ page: i + 1, text }))), updatedAtMs: file.createdAtMs,
          }).run();
        },
      });
    }

    await installFixtureModel(handle);
    const { location, storagePlace } = await import("@/db/schema");
    const fixtureProperty = handle.db.select({ id: location.id }).from(location).where(eq(location.slug, "property")).get();
    if (fixtureProperty) {
      const now = Date.now();
      writeTx(handle.db, (tx) => tx.insert(storagePlace).values(E2E_RECEIPT_SHELVES.map((name, index) => ({
        id: `fixture-receipt-shelf-${index}`, name, locationId: fixtureProperty.id, createdAtMs: now, updatedAtMs: now,
      }))).run());
    }
    await seedHaImportDevices(handle);
    await seedHaNameHistory(handle);
    await seedMissingEquipmentLinks(handle);
  } finally {
    setDbForTests(null);
    handle.close();
  }
}

/**
 * The fixture package is generated by `pnpm fixture:model` and may legitimately be absent; the
 * auth suite does not need it, so a missing fixture is a note rather than a failure.
 */
async function installFixtureModel(handle: DbHandle): Promise<void> {
  if (!fs.existsSync(path.join(FIXTURE_MODEL_DIR, "model.json"))) {
    log(`no fixture model at ${FIXTURE_MODEL_DIR} — skipping the model install`);
    return;
  }
  try {
    const pkg = await import("@/server/house-model/package");
    const result = await pkg.installPackage(FIXTURE_MODEL_DIR);
    log(`installed fixture model ${result.modelId} @ ${result.fingerprint}`);

    // Register the revision, exactly as `vh-admin model-import` does. Without it there is no
    // `model_revision` row, so `listPlacements()` answers `NotPersistedError` and nothing in the
    // workspace can be placed or saved — which is why the placement e2e test used to be skipped.
    pkg.invalidatePackageCache();
    const current = await pkg.getCurrentPackage();
    if (!current) return;
    const { registerRevision } = await import("@/server/house-model/revision");
    const registered = registerRevision(handle, current, null);
    log(`registered revision ${registered.status}: ${registered.revisionId}`);

    await seedPlaceableEquipment(handle);
  } catch (err) {
    // A half-generated fixture must not take the whole auth suite down with it.
    log(`fixture model install failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function seedHaNameHistory(handle: DbHandle): Promise<void> {
  const { haEntityRename, appAlert } = await import("@/db/schema");
  const { writeTx } = await import("@/db/client");
  const at = Date.now();
  writeTx(handle.db, tx => {
    const registryId = "e2e-desktop-motion-occupancy";
    for (let i = 0; i < 26; i++) {
      tx.insert(haEntityRename).values({ id: `name-change-${i}`, registryId,
        oldEntityId: `binary_sensor.hall_${i}`, newEntityId: `binary_sensor.hall_${i + 1}`,
        source: "registry_sync", detectedAtMs: at + i }).run();
    }
    tx.insert(appAlert).values({ id: "legacy-rename", kind: "ha_entity_renamed", severity: "info",
      title: "Routine fixture rename", dedupeKey: "legacy-rename", firstSeenAtMs: at, lastSeenAtMs: at }).run();
  });
}

/**
 * One piece of equipment with no placement, so the workspace has something to place.
 *
 * Deliberately an *outdoor* fixture: the flow it exercises — place something that resolves to no
 * room — is the one that used to be impossible, and a yard lamp is the honest example of it.
 */
async function seedPlaceableEquipment(handle: DbHandle): Promise<void> {
  const { asset } = await import("@/db/schema");
  const { newId, nowMs } = await import("@/db/ids");
  const { writeTx } = await import("@/db/client");
  const at = nowMs();
  for (const name of E2E_PLACEABLE_NAMES) {
  writeTx(handle.db, (tx) => {
    tx.insert(asset)
      .values({
        id: newId(),
        name,
        category: "outdoor",
        manufacturer: null,
        modelName: null,
        serialNumber: null,
        productCode: null,
        locationId: null,
        parentAssetId: null,
        isVirtual: false,
        status: "installed",
        installedOn: null,
        installedOnPrecision: "unknown",
        currency: "EUR",
        notes: null,
        createdAtMs: at,
        createdBy: null,
        updatedAtMs: at,
        updatedBy: null,
      })
      .run();
  });
  }
  log(`seeded placeable equipment: ${E2E_PLACEABLE_NAMES.join(", ")}`);
}

/** Synthetic registry rows only; no worker or real HA connection is used. */
async function seedMissingEquipmentLinks(handle: DbHandle): Promise<void> {
  const { asset, assetHaLink, appAlert, haDevice, haEntity, haEntityState } = await import("@/db/schema");
  const { writeTx } = await import("@/db/client");
  const at = Date.now();
  writeTx(handle.db, tx => {
    for (const viewport of E2E_HA_FIXTURE_KEYS) {
      const product = `fixture-product-${viewport}`;
      tx.insert(asset).values({ id: product, name: `Test ${viewport} air cleaner`, status: "installed", category: "other",
        createdAtMs: at, updatedAtMs: at }).run();
      tx.insert(haDevice).values({ deviceId: product, name: "Synthetic cleaner", manufacturer: "Demo make",
        model: "Airplus", modelCode: `AX-23-${viewport}`, serialNumber: `SN-804-${viewport}`, firstSeenMs: at, lastSeenMs: at }).run();
      tx.insert(assetHaLink).values({ id: product, assetId: product, linkKind: "device", haDeviceId: product,
        role: "status", linkState: "active", createdAtMs: at, updatedAtMs: at }).run();

      // Separate status link without a notification. Repairing it cannot consume a bell fixture.
      const link = `fixture-fan-${viewport}`;
      tx.insert(asset).values({ id: link, name: `Exhaust ${viewport}`, status: "installed", category: "other",
        createdAtMs: at, updatedAtMs: at }).run();
      tx.insert(haDevice).values({ deviceId: link, name: `Exhaust controller ${viewport}`, firstSeenMs: at, lastSeenMs: at }).run();
      for (const phase of ["former", "upper", "lower"]) {
        const registryId = `${link}-${phase}`;
        const entityId = `sensor.exhaust_${viewport}_${phase}`;
        tx.insert(haEntity).values({ registryId, deviceId: link, entityId, domain: "sensor", name: `${phase} speed`,
          removedAtMs: phase === "former" ? at : null, firstSeenMs: at, lastSeenMs: at }).run();
        if (phase === "former") tx.insert(assetHaLink).values({ id: registryId, assetId: link, linkKind: "entity",
          haEntityRegistryId: registryId, role: "status", entityIdSnapshot: entityId, linkState: "missing",
          linkStateChangedAtMs: at, createdAtMs: at, updatedAtMs: at }).run();
      }

      // Two independent meters on one panel. Each missing reading has one replacement.
      const panel = `fixture-panel-${viewport}`;
      tx.insert(asset).values({ id: panel, name: `Panel ${viewport}`, status: "installed", category: "other",
        createdAtMs: at, updatedAtMs: at }).run();
      for (const circuit of ["pump", "heater"]) {
        const deviceId = `${panel}-${circuit}`;
        tx.insert(haDevice).values({ deviceId, name: `Panel ${circuit} meter`, firstSeenMs: at, lastSeenMs: at }).run();
        for (const phase of ["former", "current"]) {
          const registryId = `${deviceId}-${phase}`;
          const entityId = `sensor.panel_${viewport}_${circuit}_${phase}`;
          tx.insert(haEntity).values({ registryId, deviceId, entityId, domain: "sensor", name: `${circuit} watts`,
            deviceClass: "power", unitOfMeasurement: "W", removedAtMs: phase === "former" ? at : null,
            firstSeenMs: at, lastSeenMs: at }).run();
          if (phase !== "former") continue;
          tx.insert(assetHaLink).values({ id: registryId, assetId: panel, linkKind: "entity", haEntityRegistryId: registryId,
            role: "power", entityIdSnapshot: entityId, linkState: "missing", linkStateChangedAtMs: at,
            createdAtMs: at, updatedAtMs: at }).run();
          tx.insert(appAlert).values({ id: registryId, kind: "ha_link_missing", severity: "warning", entityTable: "asset_ha_link",
            entityId: registryId, title: `Panel ${viewport} ${circuit} connection`, firstSeenAtMs: at, lastSeenAtMs: at,
            dedupeKey: `ha_link_missing:${registryId}` }).run();
        }
      }

      const id = `fixture-repair-${viewport}`;
      tx.insert(asset).values({ id, name: `Fixture ${viewport} energy meter`, status: "installed", category: "other", createdAtMs: at, updatedAtMs: at }).run();
      tx.insert(haDevice).values({ deviceId: id, name: `Fixture ${viewport} meter device`, firstSeenMs: at, lastSeenMs: at }).run();
      for (const key of ["old", "another_old", "house", "charger", "energy"]) {
        const missing = key.includes("old");
        const registryId = `${id}-${key}`;
        const entityId = `sensor.fixture_${viewport}_${key}_power`;
        tx.insert(haEntity).values({ registryId, deviceId: id, entityId, domain: "sensor",
          name: `${key} power`, removedAtMs: missing ? at : null, firstSeenMs: at, lastSeenMs: at }).run();
        if (!missing) {
          const energy = key === "energy";
          tx.insert(haEntityState).values({ registryId, entityId, state: "42",
            attributesJson: JSON.stringify({ device_class: energy ? "energy" : "power", unit_of_measurement: energy ? "kWh" : "W" }),
            lastUpdatedMs: at, lastChangedMs: at, observedAtMs: at }).run();
          continue;
        }
        const linkId = `${registryId}-link`;
        tx.insert(assetHaLink).values({ id: linkId, assetId: id, linkKind: "entity", haEntityRegistryId: registryId, role: "power",
          entityIdSnapshot: entityId, notes: "Reading for the panel", linkState: "missing", linkStateChangedAtMs: at, createdAtMs: at, updatedAtMs: at }).run();
        tx.insert(appAlert).values({ id: `${linkId}-alert`, kind: "ha_link_missing", severity: "warning", entityTable: "asset_ha_link",
          entityId: linkId, title: key === "old" ? "Home Assistant link missing for Former meter" : `Fixture ${viewport} ${key} power link missing`,
          firstSeenAtMs: at, lastSeenAtMs: at, dedupeKey: `ha_link_missing:${linkId}` }).run();
      }
    }
  });
}

async function seedHaImportDevices(handle: DbHandle): Promise<void> {
  const { asset, assetHaLink, haArea, haDevice, haEntity, haEntityRename, haEntityState, location, locationMapping } = await import("@/db/schema");
  const { eq } = await import("drizzle-orm");
  const { writeTx } = await import("@/db/client");
  const at = Date.now();
  writeTx(handle.db, (tx) => {
    const room = tx.select({ id: location.id, parent: location.parentId }).from(location).where(eq(location.name, "Room B")).get();
    if (room) {
      const areaId = "fixture-display-area";
      tx.insert(haArea).values({ areaId, name: "Display area", lastSeenMs: at }).run();
      tx.insert(locationMapping).values({ id: "fixture-display-map", haKind: "area", haId: areaId, locationId: room.id,
        source: "confirmed", createdAtMs: at, updatedAtMs: at }).run();
      tx.insert(haDevice).values({ deviceId: "fixture-display", name: "Mapped fixture display", areaId,
        firstSeenMs: at, lastSeenMs: at }).run();
      // Independent, read-only equipment samples. No worker, imports or registry devices required.
      for (const [part, watts] of [["Desk", "12"], ["Wall", "362"], ["Pendant", "unavailable"]] as const) {
        const id = "studio-" + part.toLowerCase();
        tx.insert(asset).values({ id, name: "Studio " + part, locationId: room.id, category: "electrical",
          status: "installed", createdAtMs: at, updatedAtMs: at }).run();
        for (const domain of ["light", "sensor"]) {
          const entityId = domain + "." + id.replace("-", "_");
          const registryId = "fixture-" + domain + "-" + id;
          tx.insert(haEntity).values({ registryId, entityId, domain, name: domain === "light" ? "Lamp" : "Meter",
            firstSeenMs: at, lastSeenMs: at }).run();
          tx.insert(haEntityState).values({ registryId, entityId, state: domain === "light" ? part === "Wall" ? "off" : "on" : watts,
            attributesJson: domain === "light" ? "{}" : JSON.stringify({ device_class: "power", unit_of_measurement: "W" }),
            lastUpdatedMs: at, lastChangedMs: at, observedAtMs: at }).run();
          tx.insert(assetHaLink).values({ id: registryId, assetId: id, linkKind: "entity", haEntityRegistryId: registryId,
            entityIdSnapshot: entityId, role: domain === "light" ? "primary" : "power", linkState: "active",
            createdAtMs: at, updatedAtMs: at }).run();
        }
      }
    }
    // Standalone entities stay out of device import while exercising the equipment picker's old 400-row cutoff.
    for (let index = 0; index < 405; index++) {
      const suffix = String(index).padStart(3, "0");
      tx.insert(haEntity).values({ registryId: "entity-search-" + suffix, entityId: "sensor.z_search_fixture_" + suffix,
        originalName: "Paging sample " + suffix, domain: "sensor", firstSeenMs: at, lastSeenMs: at }).run();
    }
    for (const viewport of E2E_HA_FIXTURE_KEYS) {
      if (room?.parent) for (const side of ["west", "east"]) {
        const areaId = `sconces-${viewport}-${side}`;
        tx.insert(location).values({ id: areaId + "-room", slug: areaId, parentId: room.parent, kind: "room",
          name: `Nook ${viewport} ${side}`, createdAtMs: at, updatedAtMs: at }).run();
        tx.insert(haArea).values({ areaId, name: `Annex ${viewport} ${side}`, lastSeenMs: at }).run();
        for (const pos of side === "west" ? ["outer", "inner"] : ["outer"]) {
          const id = areaId + "-" + pos;
          tx.insert(haDevice).values({ deviceId: id, name: `Sconce ${viewport} ${side} ${pos}`, areaId,
            firstSeenMs: at - 1000, lastSeenMs: at }).run();
          tx.insert(haEntity).values({ deviceId: id, registryId: id + "-entity",
            entityId: `light.sconce_${viewport}_${side}_${pos}`, domain: "light", platform: "demo",
            liveState: "off", liveRestored: false, liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
        }
      }
      if (room) for (const domain of ["fan", "switch"]) {
        const id = `study-${viewport}-${domain}`;
        tx.insert(haDevice).values({ deviceId: id, name: `Study ${viewport}-pair ${domain}`,
          areaId: "fixture-display-area", firstSeenMs: at - 6000, lastSeenMs: at }).run();
        tx.insert(haEntity).values({ deviceId: id, registryId: id + "-entry", domain, platform: "demo",
          entityId: `${domain}.study_${viewport}`, liveState: "off", liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
      }
      for (const kind of ["probe", "logger", "reader", "adapter", "counter"]) {
        const unit = `inspector-${viewport}-${kind}`;
        tx.insert(haDevice).values({ deviceId: unit, name: `Inspector ${viewport} ${kind}`, areaId: room ? "fixture-display-area" : null,
          manufacturer: "Synthetic", model: `Series ${viewport} ${kind}`, firstSeenMs: at, lastSeenMs: at }).run();
        const address = `sensor.inspector_${viewport}_${kind}`;
        tx.insert(haEntity).values({ deviceId: unit, registryId: unit, entityId: address, domain: "sensor", name: "Probe reading",
          liveState: "14", liveRestored: false, liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
        if (kind === "probe") {
          tx.insert(haEntityRename).values({ id: unit, registryId: unit, newEntityId: address,
            oldEntityId: `sensor.former_probe_${viewport}`, source: "event", detectedAtMs: at }).run();
          tx.insert(haEntity).values({ deviceId: unit, registryId: unit + "-switch", entityId: `switch.inspector_${viewport}`,
            domain: "switch", name: "Probe switch", liveState: "on", liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
        }
      }
      for (const side of ["left", "right", "centre"]) {
        const id = `unsorted-${viewport}-${side}`;
        const name = `Dock ${viewport}-kit ${side}`;
        tx.insert(haDevice).values({ deviceId: id, name, firstSeenMs: at, lastSeenMs: at }).run();
        tx.insert(haEntity).values({ deviceId: id, registryId: id + "-entity", entityId: `light.dock_${viewport}_${side}`,
          domain: "light", platform: "demo", liveState: "on", liveRestored: false, liveAtMs: at,
          firstSeenMs: at, lastSeenMs: at }).run();
        if (room && side === "left") tx.insert(asset).values({ id: id + "-unit", name, locationId: room.id,
          status: "installed", category: "other", createdAtMs: at, updatedAtMs: at }).run();
      }
      for (const side of ["north", "south", "spare"]) {
        const id = `guide-${viewport}-${side}`;
        tx.insert(haDevice).values({
          deviceId: id, name: `Porch ${viewport} ${side}`, areaId: room && side !== "spare" ? "fixture-display-area" : null,
          manufacturer: "Demo", model: "Entry", firstSeenMs: at, lastSeenMs: at,
        }).run();
        tx.insert(haEntity).values({ deviceId: id, registryId: id + "-entity", entityId: `light.guide_${viewport}_${side}`,
          domain: "light", platform: "demo", liveState: "off", liveRestored: false, liveAtMs: at,
          firstSeenMs: at, lastSeenMs: at }).run();
      }
      for (const side of ["front", "rear"]) {
        const id = `remote-unit-${viewport}-${side}`;
        tx.insert(asset).values({ id, name: `Control ${viewport}-kit ${side}`, locationId: room?.id ?? null,
          status: "installed", category: "other", createdAtMs: at, updatedAtMs: at }).run();
      }
      for (const suffix of ["", "_backup"]) {
        const id = `paired-${viewport}${suffix}`;
        const entityId = `light.twins_${viewport}${suffix}`;
        tx.insert(haDevice).values({ deviceId: id, name: `Twin ${viewport}-kit`, areaId: room ? "fixture-display-area" : null,
          firstSeenMs: at, lastSeenMs: at }).run();
        tx.insert(haEntity).values({ deviceId: id, registryId: id + "-entity", entityId,
          domain: "light", platform: "demo", liveState: "off", liveRestored: false, liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
      }
      for (const kind of ["light", "climate"]) {
        const id = `review-${viewport}-${kind}`;
        tx.insert(haDevice).values({ deviceId: id, name: `Review ${viewport}-kit ${kind}`, model: "Selection fixture",
          areaId: room ? "fixture-display-area" : null, firstSeenMs: at, lastSeenMs: at }).run();
        tx.insert(haEntity).values({ deviceId: id, registryId: id + "-entity", entityId: `${kind}.review_${viewport}`,
          domain: kind, liveState: "off", liveRestored: false, liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
      }
      const monitor = `fixture-monitor-${viewport}`;
      tx.insert(haDevice).values({ deviceId: monitor, name: `Fixture ${viewport} monitor`, manufacturer: "Synthetic",
        model: "Enviro unit", areaId: room ? "fixture-display-area" : null, firstSeenMs: at, lastSeenMs: at }).run();
      for (const kind of ["temperature", "battery", "relay"]) {
        const domain = kind === "relay" ? "switch" : "sensor";
        const registryId = `${monitor}-${kind}`;
        const entityId = `${domain}.monitor_${viewport}_${kind}`;
        const state = kind === "relay" ? "off" : kind === "battery" ? "68" : "unavailable";
        const name = kind === "temperature" ? "Lämpökäyrä" : kind === "battery" ? "Monitor charge" : "Fan relay";
        tx.insert(haEntity).values({ registryId, deviceId: monitor, entityId, domain, name,
          entityCategory: kind === "battery" ? "diagnostic" : null, liveState: state, liveRestored: false,
          liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
        tx.insert(haEntityState).values({ entityId, registryId, state, lastChangedMs: at, lastUpdatedMs: at, observedAtMs: at,
          attributesJson: JSON.stringify(domain === "sensor" ? { device_class: kind, unit_of_measurement: kind === "battery" ? "%" : "°C" } : {}) }).run();
      }
      tx.update(haDevice).set({ canonicalBatteryEntityId: `${monitor}-battery` }).where(eq(haDevice.deviceId, monitor)).run();

      for (const index of [1, 2]) {
        const id = `paired-cell-${viewport}-${index}`;
        const entityId = `sensor.paired_cell_${viewport}_${index}`;
        const name = `Paired cell set${viewport}pair ${index}`;
        tx.insert(asset).values({ id, name, status: "installed", category: "other", createdAtMs: at, updatedAtMs: at }).run();
        tx.insert(haDevice).values({ deviceId: id, name, firstSeenMs: at, lastSeenMs: at }).run();
        tx.insert(haEntity).values({ registryId: id, deviceId: id, entityId, domain: "sensor", deviceClass: "battery",
          unitOfMeasurement: "%", firstSeenMs: at, lastSeenMs: at }).run();
        tx.update(haDevice).set({ canonicalBatteryEntityId: id }).where(eq(haDevice.deviceId, id)).run();
        tx.insert(assetHaLink).values({ id, assetId: id, linkKind: "entity", haEntityRegistryId: id,
          role: "battery_level", entityIdSnapshot: entityId, linkState: "active", createdAtMs: at, updatedAtMs: at }).run();
      }
      const gauge = `cell-gauge-${viewport}`;
      const reading = `sensor.cell_gauge_${viewport}`;
      tx.insert(haDevice).values({ deviceId: gauge, name: `Cell gauge ${viewport}`, firstSeenMs: at, lastSeenMs: at }).run();
      tx.insert(haEntity).values({ registryId: gauge, deviceId: gauge, entityId: reading, domain: "sensor",
        deviceClass: "battery", unitOfMeasurement: "%", liveState: "82", liveAtMs: at, liveRestored: false,
        firstSeenMs: at, lastSeenMs: at }).run();
      tx.update(haDevice).set({ canonicalBatteryEntityId: gauge }).where(eq(haDevice.deviceId, gauge)).run();
      tx.insert(haEntityState).values({ registryId: gauge, entityId: reading, state: "82",
        attributesJson: JSON.stringify({ device_class: "battery", unit_of_measurement: "%" }),
        lastChangedMs: at, lastUpdatedMs: at, observedAtMs: at }).run();

      const deviceId = `e2e-${viewport}-motion`;
      tx.insert(haDevice).values({ deviceId, name: `E2E ${viewport} motion`, manufacturer: "Synthetic", model: "Test sensor", firstSeenMs: at, lastSeenMs: at }).run();
      for (const kind of ["occupancy", "temperature", "humidity", "illuminance", "battery", "signal"]) {
        const entityId = `${kind === "occupancy" ? "binary_sensor" : "sensor"}.e2e_${viewport}_${kind}`;
        tx.insert(haEntity).values({ registryId: `${deviceId}-${kind}`, deviceId,
          entityId,
          domain: kind === "occupancy" ? "binary_sensor" : "sensor",
          // Match real HA: illuminance metadata is commonly present only on state attributes.
          deviceClass: kind === "illuminance" ? null : kind,
          entityCategory: kind === "battery" || kind === "signal" ? "diagnostic" : null,
          disabledBy: kind === "signal" ? "user" : null,
          unitOfMeasurement: kind === "illuminance" ? null :
            ({ temperature: "°C", humidity: "%", battery: "%" } as Record<string, string>)[kind] ?? null,
          liveState: kind === "occupancy" ? "off" : kind === "humidity" ? "unavailable" : "23", liveRestored: false, liveAtMs: at,
          firstSeenMs: at, lastSeenMs: at }).run();
        if (kind === "illuminance") {
          tx.insert(haEntityState).values({
            entityId,
            registryId: `${deviceId}-${kind}`,
            state: "100",
            attributesJson: JSON.stringify({ device_class: "illuminance", unit_of_measurement: "lx" }),
            lastChangedMs: at,
            lastUpdatedMs: at,
            observedAtMs: at,
          }).run();
        }
      }
      tx.insert(haEntity).values({ registryId: deviceId + "-late", deviceId, domain: "sensor", deviceClass: "temperature",
        entityId: `sensor.zzz_e2e_${viewport}_inlet`, name: "Lämpömittari", unitOfMeasurement: "°C", firstSeenMs: at, lastSeenMs: at }).run();
      const weatherDeviceId = `e2e-${viewport}-weather`;
      const weatherEntityId = `weather.e2e_${viewport}_home`;
      tx.insert(haDevice).values({ deviceId: weatherDeviceId, name: `E2E ${viewport} weather`, manufacturer: "Synthetic", model: "Test forecast", firstSeenMs: at, lastSeenMs: at }).run();
      tx.insert(haEntity).values({ registryId: `${weatherDeviceId}-entity`, deviceId: weatherDeviceId,
        entityId: weatherEntityId, domain: "weather", liveState: "cloudy", liveRestored: false,
        liveAtMs: at, firstSeenMs: at, lastSeenMs: at }).run();
      tx.insert(haEntityState).values({ entityId: weatherEntityId, registryId: `${weatherDeviceId}-entity`,
        state: "cloudy", attributesJson: JSON.stringify({ friendly_name: `E2E ${viewport} weather` }),
        lastChangedMs: at, lastUpdatedMs: at, observedAtMs: at }).run();
    }
  });
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, env, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited with ${signal ?? code}`));
    });
  });
}

async function build(env: NodeJS.ProcessEnv): Promise<void> {
  // The reader checks the local executable at request time, including on runs
  // that reuse Next's build. Keep the fixture output separate in the serving checkout.
  if (process.platform === "darwin") {
    const args = ["scripts/build-document-ocr.mjs"];
    if (env.VH_DIST_DIR === ".next-e2e") args.push("--e2e");
    await run(process.execPath, args, env);
  }
  const built = fs.existsSync(path.join(REPO_ROOT, env.VH_DIST_DIR ?? ".next", "BUILD_ID"));
  if (process.env["VH_E2E_SKIP_BUILD"] === "1" && built) {
    log("VH_E2E_SKIP_BUILD=1 and .next exists — reusing the existing build");
    return;
  }
  log("next build …");
  await run("pnpm", ["exec", "next", "build"], env);
}

let server: ChildProcess | null = null;
let dataDir: string | null = null;
let cleaned = false;

function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  if (server && server.exitCode === null) server.kill("SIGTERM");
  if (dataDir && process.env["VH_E2E_KEEP_DATA_DIR"] === "1") {
    log(`keeping data dir ${dataDir}`);
    return;
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
}

/**
 * Checkouts the production web service runs from: the gui LaunchAgent plist's WorkingDirectory,
 * plus what launchd reports for a loaded job in either domain. A system LaunchDaemon's plist is
 * root-only (0600), but `launchctl print system/<label>` is readable without privileges.
 */
function productionRoots(): string[] {
  const label = "net.machadolucas.virtual-home.web";
  const roots: string[] = [];
  const plist = path.join(os.homedir(), "Library/LaunchAgents", `${label}.plist`);
  if (fs.existsSync(plist)) {
    roots.push(execFileSync("/usr/bin/plutil", ["-extract", "WorkingDirectory", "raw", "-o", "-", plist], { encoding: "utf8" }).trim());
  }
  for (const target of [`gui/${process.getuid?.() ?? 0}/${label}`, `system/${label}`]) {
    try {
      const out = execFileSync("launchctl", ["print", target], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const dir = /^\tworking directory = (.+)$/m.exec(out)?.[1]?.trim();
      if (dir) roots.push(dir);
    } catch {
      // not loaded in this domain
    }
  }
  return roots;
}

async function main(): Promise<void> {
  // The production launchd service reads .next from its checkout. Even with synthetic data,
  // rebuilding .next there would replace live assets. The exact dedicated .next-e2e output
  // is safe; next.config.ts applies it to both build and start. Reject symlink aliases too.
  const testOutput = path.join(REPO_ROOT, ".next-e2e");
  if (fs.existsSync(testOutput) && fs.lstatSync(testOutput).isSymbolicLink()) throw new Error("E2E output must not be a symlink.");
  if (process.platform === "darwin" && process.env.VH_DIST_DIR !== ".next-e2e") {
    for (const installedRoot of productionRoots()) {
      if (fs.existsSync(installedRoot) && fs.realpathSync(installedRoot) === fs.realpathSync(REPO_ROOT)) {
        throw new Error("This checkout serves production. Run Playwright from an isolated checkout; rebuilding .next here would replace live production assets.");
      }
    }
  }
  sweepAbandonedDataDirs();
  dataDir = makeDataDir();
  log(`data dir ${dataDir}`);
  const env = serverEnv(dataDir);

  await seed(env);
  await build(env);

  log(`next start on ${BASE_URL}`);
  server = spawn("pnpm", ["exec", "next", "start", "-H", "127.0.0.1", "-p", String(PORT)], {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });

  server.on("exit", (code, signal) => {
    log(`server exited (${signal ?? code})`);
    cleanup();
    process.exit(typeof code === "number" ? code : 1);
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    cleanup();
    process.exit(0);
  });
}
process.on("exit", cleanup);

main().catch((err: unknown) => {
  console.error("[e2e] bootstrap failed:", err instanceof Error ? err.stack : err);
  cleanup();
  process.exit(1);
});
