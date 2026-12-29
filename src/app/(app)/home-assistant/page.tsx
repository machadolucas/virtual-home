import type { Metadata } from "next";
import Link from "next/link";
import { loadEnv } from "@/env";
import { requireSessionPage } from "@/server/auth/session";
import { readIntegrationStatus, workerAlive } from "@/server/ha/status";
import { importTargets } from "@/server/queries/ha/importReview";
import { adoptionRooms, areaMatchOptions } from "@/server/queries/ha/adoptionRooms";
import { listMappingLocations } from "@/server/queries/ha/mappings";
import { browseRegistry, readEntitiesByDevice } from "@/server/queries/ha/registry";
import { pageContext } from "@/server/queries/settings/household";
import { ignoredHaItems } from "@/server/services/haReview";
import { EmptyState, Panel, buttonClasses, connectionStateOf } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { equipmentDirectoryHref, equipmentImportFilters } from "../equipment/new/links";
import { RegistryBrowser, type BrowserEntity } from "../settings/home-assistant/RegistryBrowser";
import { browserEntity } from "./browserEntity";

export const metadata: Metadata = { title: "Home Assistant devices" };

type MissingUnit = { value: string; label: string; hint: string; missingCount: number };

function MissingConnections({ units }: { units: MissingUnit[] }) {
  const total = units.reduce((sum, unit) => sum + unit.missingCount, 0);
  const only = units.length === 1 ? units[0] : undefined;
  const review = (unit: MissingUnit) => (
    <Link href={`/equipment/${unit.value}?tab=connections`} prefetch={false} scroll={false}
      className="flex min-h-11 flex-wrap items-center gap-x-2 rounded-sm p-2 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
      <span className="font-medium text-accent-text underline underline-offset-4">{unit.label}</span>
      {unit.hint && <span className="text-xs text-ink-2">{unit.hint}</span>}
      <span className="text-ink-2">{unit.missingCount} missing {unit.missingCount === 1 ? "connection" : "connections"}</span>
    </Link>
  );
  return (
    <section aria-label="Missing Home Assistant connections" className="rounded-md bg-surface-2 px-1 text-sm">
      {only ? review(only) : (
        <details>
          <summary className="min-h-11 cursor-pointer px-2 py-3 font-medium text-accent-text">
            Review {total} missing connections on {units.length} units
          </summary>
          <ul className="max-h-64 divide-y divide-line overflow-y-auto border-t border-line">
            {units.map(unit => <li key={unit.value}>{review(unit)}</li>)}
          </ul>
        </details>
      )}
    </section>
  );
}

export default async function HomeAssistantDevicesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSessionPage("/home-assistant");
  const filters = equipmentImportFilters(await searchParams);
  const query = filters.get("q") ?? "";
  const showIgnored = filters.get("ignored") === "1";
  const includeHidden = filters.get("hidden") === "1";
  const showDead = filters.get("dead") === "1";
  const { db, nowMs } = pageContext();
  const locations = listMappingLocations(db).map(({ value, label, hint }) => ({ value, label, hint }));
  const [requested, ...extra] = filters.getAll("importLocation");
  const destination = locations.find(entry => entry.value === requested);
  if (extra.length || (requested !== undefined && !destination)) {
    return (
      <PageScroll>
        <EmptyState title="Location unavailable" description="Choose a current location to import equipment."
          actions={<Link href="/equipment" className={buttonClasses({ variant: "primary" })}>All equipment</Link>} />
      </PageScroll>
    );
  }

  // Switching to the full importer keeps the current search and visibility filters.
  filters.delete("importLocation");
  const status = readIntegrationStatus(db);
  const alive = workerAlive(status, nowMs, loadEnv().VH_WORKER_HEARTBEAT_MS);
  const connection = connectionStateOf(status?.state ?? null, alive);
  const ignoredItems = ignoredHaItems(db);
  const ignoredKeys = new Set(ignoredItems.map(item => `${item.kind}:${item.registryId}`));
  const registry = browseRegistry(db, {
    includeHidden, query, hideDead: !showDead, includeIgnored: showIgnored, destinationId: destination?.value,
  });

  const allDevices = registry.groups.flatMap(floor => floor.areas.flatMap(area => area.devices));
  const entitiesByDevice: Record<string, BrowserEntity[]> = {};
  const readings = readEntitiesByDevice(db, allDevices.map(device => device.deviceId), {
    includeHidden, includeIgnored: showIgnored,
  });
  for (const [deviceId, entities] of readings) {
    entitiesByDevice[deviceId] = entities.map(entity =>
      browserEntity(entity, ignoredKeys.has(`entity:${entity.registryId}`)));
  }

  const assets = importTargets(db);
  const rooms = destination ? [] : adoptionRooms(db);
  const areaMatches = !destination && !query && !showIgnored && !includeHidden && !showDead
    ? areaMatchOptions(db, rooms) : { areas: [], rooms: [] };
  const repairs = destination ? [] : assets.flatMap(({ value, label, hint, missingCount }) =>
    missingCount ? [{ value, label, hint, missingCount }] : []);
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
            adoption: device.adoption,
            canPair: device.canPair,
            firstSeenMs: device.firstSeenMs,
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
            matchedReadingRegistryId: device.matchedReadingRegistryId,
            suggestedLocationId: device.suggestedLocationId,
            suggestedLocationName: device.suggestedLocationName,
            suggestedLocationSource: device.suggestedLocationSource,
          })),
        })),
      }))}
      ignoredItems={destination ? [] : ignoredItems}
      showIgnored={showIgnored}
      hiddenDeviceCount={registry.hiddenDeviceCount}
      deadDeviceCount={registry.deadDeviceCount}
      livenessUnmeasured={registry.livenessUnmeasured}
      cacheEmpty={registry.cacheEmpty}
      includeHidden={includeHidden}
      showDead={showDead}
      query={query}
      locations={locations}
      rooms={rooms}
      areaMatches={areaMatches}
      assets={assets}
      entitiesByDevice={entitiesByDevice}
    />
  );

  return (
    <PageScroll>
      <PageHeader
        eyebrow="Home Assistant"
        title={destination ? `Add from Home Assistant in ${destination.label}` : "Devices"}
        description={destination
          ? "Choose a device and check its room before saving."
          : <span className="max-sm:sr-only">Add equipment or connect a device to a unit you already have.</span>}
        actions={<div className="flex max-w-full flex-wrap gap-2">
          {destination && <Link href={equipmentDirectoryHref(destination.value)} className={`${buttonClasses({ variant: "secondary" })} max-w-full`}>
            <span className="truncate">Back to {destination.label}</span>
          </Link>}
          <Link href="/settings/home-assistant" prefetch={false} className={buttonClasses({ variant: "secondary" })}>
            Home Assistant settings
          </Link>
        </div>}
      />
      {repairs.length > 0 && <MissingConnections units={repairs} />}
      <Panel
        className="overflow-clip!"
        title={<span id="device-import" className="scroll-mt-24" tabIndex={-1}>Import &amp; link</span>}
        subtitle={connection !== "connected" && !registry.cacheEmpty
          ? "Showing saved devices. Updates may be delayed."
          : undefined}
      >
        {browser}
      </Panel>
      {destination && <Link href={filters.size ? `/home-assistant?${filters}` : "/home-assistant"}
        className="text-sm text-accent-text underline">
        Import several devices or manage ignored items
      </Link>}
    </PageScroll>
  );
}
