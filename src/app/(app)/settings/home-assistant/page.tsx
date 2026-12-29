import Link from "next/link";
import { ignoredHaItems } from "@/server/services/haReview";
import { IgnoredItems } from "@/features/ha/ReviewControls";
import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, ConnectionPill, EmptyState, Panel, buttonClasses, connectionStateOf } from "@/ui";
import { equipmentDirectoryHref } from "../../equipment/new/links";
import { PageHeader } from "@/ui/shell";
import type { IntegrationState } from "@/db/schema";
import { pageContext } from "@/server/queries/settings/household";
import { listEquipmentChoices } from "@/server/queries/assets/equipmentChoices";
import { importTargets } from "@/server/queries/ha/importReview";
import { listPartOptions } from "@/server/queries/inventory/list";
import {
  browseRegistry,
  readEntitiesByDevice,
} from "@/server/queries/ha/registry";
import { listConditionRules, listLocationMappings, listMappingLocations } from "@/server/queries/ha/mappings";
import { readIntegrationStatus, workerAlive } from "@/server/ha/status";
import { formatAge, isoOf } from "@/features/settings/format";
import { loadEnv } from "@/env";
import { MappingsTable } from "./MappingsTable";
import { RegistryBrowser, type BrowserEntity } from "./RegistryBrowser";
import { RulesPanel } from "./RulesPanel";

export const metadata: Metadata = { title: "Home Assistant" };

/**
 * `/settings/home-assistant` — the connection, the cached registry, the mappings and the rules.
 *
 * The distinction this page exists to make: a stale heartbeat means **the worker** is down, which
 * is a different message from "Home Assistant is unreachable". Blaming HA for a dead worker is the
 * kind of bug that costs an hour of debugging the wrong box, so the two are reported separately
 * and neither is guessed from the other.
 *
 * The pill in the header comes from `connectionStateOf` in `@/ui/status` — the same function the
 * app shell's pill and the Today banner use, so two pills on one screen cannot disagree.
 */
export default async function HomeAssistantSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSessionPage("/settings/home-assistant");
  const params = await searchParams;
  const query = firstValue(params["q"]) ?? "";
  const showIgnored = firstValue(params["ignored"]) === "1";
  const includeHidden = firstValue(params["hidden"]) === "1";
  // Dead rows are out by default; `?dead=1` brings them back for the rare "where did my washing
  // machine go" moment.
  const showDead = firstValue(params["dead"]) === "1";

  const context = pageContext();
  if (params.section === "rules" && params.importLocation === undefined) {
    return <RuleSettings context={context} accountId={session.user.id} focused
      origin={typeof params.fromEquipment === "string" ? params.fromEquipment : undefined} />;
  }
  const { db, nowMs } = context;
  const mappingLocations = listMappingLocations(db);
  const locations = mappingLocations.map(({ value, label, hint }) => ({ value, label, hint }));
  const requested = params.importLocation;
  const destination = locations.find(entry => entry.value === requested);
  if (requested !== undefined && !destination) {
    return <EmptyState title="Location unavailable" description="Choose a current location to import equipment."
      actions={<Link href="/equipment" className={buttonClasses({ variant: "primary" })}>All equipment</Link>} />;
  }
  const env = loadEnv();
  const status = readIntegrationStatus(db);
  const alive = workerAlive(status, nowMs, env.VH_WORKER_HEARTBEAT_MS);

  const ignoredItems = ignoredHaItems(db);
  const ignoredKeys = new Set(ignoredItems.map(item => `${item.kind}:${item.registryId}`));
  const registry = browseRegistry(db, { includeHidden, query, hideDead: !showDead, includeIgnored: showIgnored });

  const allDevices = registry.groups.flatMap(floor => floor.areas.flatMap(area => area.devices));
  const entitiesByDevice: Record<string, BrowserEntity[]> = {};
  const readings = readEntitiesByDevice(db, allDevices.map(device => device.deviceId), {
    includeHidden, includeIgnored: showIgnored,
  });
  for (const [deviceId, entities] of readings) {
    entitiesByDevice[deviceId] = entities.map(entity => ({
      registryId: entity.registryId,
      ignored: ignoredKeys.has(`entity:${entity.registryId}`),
      entityId: entity.entityId,
      domain: entity.domain,
      name: entity.name,
      originalName: entity.originalName,
      deviceClass: entity.deviceClass,
      unitOfMeasurement: entity.unitOfMeasurement,
      ...(entity.batteryConflict ? { batteryConflict: true } : {}),
      entityCategory: entity.entityCategory,
      state: entity.state,
      liveness: entity.liveness,
      liveState: entity.liveState,
      disabledBy: entity.disabledBy,
      hiddenBy: entity.hiddenBy,
      linkedAssetName: entity.linkedAssetName,
      linkedAssetIds: entity.linkedAssetIds,
    }));
  }

  const browser = (
    <RegistryBrowser
      key={JSON.stringify([session.user.id, destination?.value])}
      accountId={session.user.id}
      destination={destination}
      groups={registry.groups.map((floor) => ({
        floorId: floor.floorId,
        floorName: floor.floorName,
        areas: floor.areas.map((area) => ({
          areaId: area.areaId,
          areaName: area.areaName,
          devices: area.devices.map((device) => ({
            deviceId: device.deviceId,
            ignored: ignoredKeys.has(`device:${device.deviceId}`),
            name: device.name,
            nameByUser: device.nameByUser,
            manufacturer: device.manufacturer,
            model: device.model,
            areaName: device.areaName,
            entryType: device.entryType,
            entityCount: device.entityCount,
            visibleEntityCount: device.visibleEntityCount,
            liveEntityCount: device.liveEntityCount,
            deadEntityCount: device.deadEntityCount,
            livenessUnmeasured: device.livenessUnmeasured,
            linkedAssetId: device.linkedAssetId,
            linkedAssetName: device.linkedAssetName,
            owners: device.owners,
            reviewKey: device.reviewKey,
            possible: device.possible,
            matchedReading: device.matchedReading,
            suggestedLocationId: device.suggestedLocationId,
            suggestedLocationName: device.suggestedLocationName,
            suggestedLocationSource: device.suggestedLocationSource,
          })),
        })),
      }))}
      deviceCount={registry.deviceCount}
      hiddenDeviceCount={registry.hiddenDeviceCount}
      deadDeviceCount={registry.deadDeviceCount}
      livenessUnmeasured={registry.livenessUnmeasured}
      cacheEmpty={registry.cacheEmpty}
      includeHidden={includeHidden}
      showDead={showDead}
      query={query}
      locations={locations}
      assets={importTargets(db)}
      entitiesByDevice={entitiesByDevice}
    />
  );

  if (destination) {
    return <>
      <PageHeader eyebrow="Equipment" title={`Add from Home Assistant in ${destination.label}`}
        description="Choose a device to add. Check the room and name before saving."
        actions={<Link href={equipmentDirectoryHref(destination.value)} className={buttonClasses({ variant: "secondary" })}>
          Back to {destination.label}
        </Link>} />
      <Panel title="Home Assistant devices">{browser}</Panel>
      <Link href="/settings/home-assistant#device-import" className="text-sm text-accent-text underline">
        Import several devices or manage ignored items
      </Link>
    </>;
  }

  const connected = alive && status?.state === "subscribed";
  const setupNeeded = !env.HA_URL || status?.state === "auth_failed";
  const shortcuts = [
    ["#device-import", "Devices"], ["#ha-rooms", "Room matches"], ["#ha-rules", "Reminder rules"],
  ] as const;

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Home Assistant"
        description="Add devices and choose which readings should trigger reminders. Renames update automatically. Your custom names stay as you set them."
        actions={<ConnectionPill state={connectionStateOf(status?.state ?? null, alive)} />}
      />

      <nav aria-label="Home Assistant sections" className="flex flex-wrap gap-2">
        {shortcuts.map(([href, label]) => (
          <a key={href} href={href} className={buttonClasses({ variant: "secondary", size: "sm" })}>{label}</a>
        ))}
        <Link prefetch={false} href="/settings/home-assistant/name-changes" className={buttonClasses({ variant: "ghost", size: "sm" })}>
          Name change history
        </Link>
      </nav>

      <details open={!connected && (!setupNeeded || registry.cacheEmpty || status?.state === "auth_failed")}
        className="rounded-lg border border-line bg-surface px-4 text-sm">
        <summary className="cursor-pointer py-3 font-medium">
          Connection details
          <span className="ml-2 font-normal text-ink-2">
            {connected ? "Receiving updates" : setupNeeded ? "Setup needed" : "Check the connection"}
          </span>
        </summary>
        {status === null ? (
          <p className="max-w-prose text-sm leading-6 text-ink-2">
            Waiting for the background service to report its first connection.
          </p>
        ) : (
          <>
            <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
              <Detail term="State" value={STATE_LABEL[status.state]}>
                {STATE_HELP[status.state]}
              </Detail>
              <Detail term="Background service" value={alive ? "Running" : "Not running"}>
                {alive
                  ? `Heartbeat ${formatAge(status.heartbeatAtMs, nowMs) ?? "unknown"}, every ${Math.round(env.VH_WORKER_HEARTBEAT_MS / 1000)} s.`
                  : `Its last heartbeat was ${formatAge(status.heartbeatAtMs, nowMs) ?? "never"}. A stale heartbeat means the worker is down — not that Home Assistant is unreachable.`}
              </Detail>
              <Detail term="Home Assistant version" value={status.haVersion ?? "Not reported"} />
              <Detail
                term="Last successful message"
                value={formatAge(status.lastOkAtMs, nowMs) ?? "Never"}
              >
                {isoOf(status.lastOkAtMs) ?? undefined}
              </Detail>
              <Detail term="Reconnects" value={String(status.reconnectCount)}>
                Since the worker last started. A number that keeps climbing means a flaky link.
              </Detail>
              <Detail term="Entities cached" value={String(status.entityCount)}>
                Only the entities something actually references — a link, a canonical battery, or a
                rule. Not the whole instance.
              </Detail>
            </dl>
            {status.lastError === null ? null : (
              <div className="mt-4 border-t border-line pt-4">
                <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-ink-3">
                  Last error
                </h3>
                <p className="mt-1 max-w-prose break-words font-mono text-xs leading-5 text-overdue">
                  {status.lastError}
                </p>
                <p className="mt-1 text-xs text-ink-3">
                  The access token has been removed. Check for private details before sharing.
                </p>
              </div>
            )}
          </>
        )}
        <details open={setupNeeded} className="mt-3 border-t border-line">
          <summary className="cursor-pointer py-3 font-medium">Server setup</summary>
          <ol className="mb-3 flex max-w-prose list-decimal flex-col gap-1.5 pl-5 leading-6 text-ink-2">
            <li>Create a long-lived access token in your Home Assistant profile.</li>
            <li>
              On the server, set <code>HA_URL</code> and <code>HA_TOKEN</code> in{" "}
              <code className="break-all">$VH_DATA_DIR/secrets/vh.env</code> (permissions 0600).
              Keep the token on the server.
            </li>
            <li>Restart the worker and check the connection here.</li>
          </ol>
          <p className="mb-4 break-words text-xs leading-5 text-ink-3">
            {env.HA_URL ? <>Configured server · <code>{env.HA_URL}</code></>
              : "You can still use schedules and history without connecting Home Assistant."}
          </p>
        </details>
      </details>

      <Panel
        className="overflow-clip!"
        title={<span id="device-import" className="scroll-mt-24" tabIndex={-1}>Import &amp; link</span>}
        subtitle="Import one device or select several to review their rooms, categories and readings together."
      >
        <IgnoredItems items={ignoredItems} showIgnored={showIgnored}/>
        {browser}
      </Panel>

      <Panel
        title={<span id="ha-rooms" className="scroll-mt-24" tabIndex={-1}>Room matches</span>}
        subtitle="Confirm a match once to place new equipment in that room and group it in the 3D view."
      >
        <MappingsTable accountId={session.user.id} rows={listLocationMappings(db, mappingLocations)} locations={mappingLocations} />
      </Panel>

      <RuleSettings context={context} accountId={session.user.id} />

      <p className="text-xs leading-5 text-ink-3">
        <Badge tone="neutral" size="sm">
          unknown
        </Badge>{" "}
        and{" "}
        <Badge tone="neutral" size="sm">
          unavailable
        </Badge>{" "}
        are stored exactly as Home Assistant sends them and are never turned into a value. A battery
        entity reporting <code className="font-mono">unavailable</code> is a battery we know nothing
        about, which is not the same as a battery at 0 %.
      </p>
    </>
  );
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const STATE_LABEL: Record<IntegrationState, string> = {
  connecting: "Connecting",
  authenticating: "Authenticating",
  syncing: "Syncing the registry",
  subscribed: "Connected and subscribed",
  degraded: "Degraded",
  auth_failed: "The token was rejected",
  disconnected: "Disconnected",
};

const STATE_HELP: Record<IntegrationState, string> = {
  connecting: "Opening the WebSocket.",
  authenticating: "The socket is open; the token is being checked.",
  syncing: "Reading the area, floor, device and entity registries.",
  subscribed: "Receiving state changes as they happen.",
  degraded: "Connected, but something is not working as it should — see the last error.",
  auth_failed:
    "Home Assistant refused the token. Create a new long-lived token and put it in the secrets file; retrying will not help.",
  disconnected: "No socket. The worker retries with backoff.",
};

function Detail({
  term,
  value,
  children,
}: {
  term: string;
  value: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs font-medium uppercase tracking-[0.06em] text-ink-3">{term}</dt>
      <dd className="vh-tnum text-sm text-ink">{value}</dd>
      {children === undefined ? null : (
        <dd className="max-w-prose text-xs leading-5 text-ink-3">{children}</dd>
      )}
    </div>
  );
}

/** Equipment shortcuts skip the device importer and its full registry payload. */
function RuleSettings({ context, accountId, focused, origin }: {
  context: ReturnType<typeof pageContext>; accountId: string; focused?: boolean; origin?: string;
}) {
  const { db, household } = context;
  const units = listEquipmentChoices(db);
  const from = origin ? units.find(unit => unit.id === origin) : undefined;
  return (
    <>
      {focused && <PageHeader eyebrow="Settings" title="Home Assistant" actions={<>
        {from && <Link prefetch={false} href={`/equipment/${encodeURIComponent(from.id)}?tab=connections`}
          className={buttonClasses({ variant: "secondary", size: "sm" })}>
          <span className="max-w-56 truncate">Back to {from.name}</span>
        </Link>}
        <Link prefetch={false} href="/settings/home-assistant" className={buttonClasses({ variant: "secondary", size: "sm" })}>
          All Home Assistant settings
        </Link>
      </>} />}
      <Panel
        title={<span id="ha-rules" className="scroll-mt-24" tabIndex={-1}>Reminder rules</span>}
        subtitle="Choose when a reading needs attention and when to clear the reminder."
      >
        <RulesPanel
          rules={listConditionRules(db)}
          assets={units
            .filter(unit => unit.status === "installed" || unit.status === "planned")
            .map(unit => ({ value: unit.id, label: unit.name, hint: unit.locationName ?? undefined }))}
          accountId={accountId}
          parts={listPartOptions(db, { excludeKits: true }).map((part) => ({
            value: part.id,
            label: part.name,
            hint: part.spec ?? part.unit,
          }))}
          householdDefaults={{
            thresholdPct: household.batteryThresholdPct,
            clearPct: household.batteryClearPct,
            sustainMinutes: household.batterySustainMinutes,
            clearSustainMinutes: household.batteryClearSustainMinutes,
          }}
        />
      </Panel>
    </>
  );
}
