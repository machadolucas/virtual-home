"use client";
import Link from "next/link";
import { requestEditSwitch } from "../edit/confirmSwitch";
import { framePlacedEquipment } from "../equipmentFrame";
import { useStore } from "zustand";
import { EquipmentHaControls } from "@/features/assets/EquipmentHaControls";
import { Focus, Move3d } from "lucide-react";
import { displayNameForNode } from "@/house/model/labelPreferences";
import { readableEntityName } from "@/domain/haReadings";
import { diagnosticMeasurement, visibleMeasurement, formatEquipmentReading } from "@/house/model/equipmentLabel";
import { isSpotlightSymbol, placementLightEntity } from "@/house/model/equipmentLight";
import type { PlacementId, PlacementLinkedEntity } from "@/house/model/types";
import {
  classifyBattery,
  classifyState,
  haStore,
  placementEntityReference,
  readEntityState,
  readingConnection,
  type ConnectionState,
  type EntityState,
  type StateClass,
} from "@/house/store/haStore";
import { useHouseRuntime, useHouseStore, useShallow } from "../../hooks/useHouseStore";
import { useNow } from "../../hooks/useReducedMotion";
import { IssueList } from "./IssueList";
import { Row } from "./RoomInspector";

export function EquipmentInspector({ placementId }: { placementId: PlacementId }) {
  const runtime = useHouseRuntime();
  const { index, placements, labelPreferences } = useHouseStore(
    useShallow((s) => ({ index: s.index, placements: s.placements, labelPreferences: s.labelPreferences })),
  );
  const beginEdit = useHouseStore((s) => s.beginEdit);
  const placement = placements.find((p) => p.id === placementId);

  // One selector per entity, so a temperature change re-renders only this card.
  const entity = useStore(haStore, (s) =>
    readEntityState(s.entities, placementEntityReference(placement?.entityId, placement?.linkedEntities)),
  );
  const connection = useStore(haStore, readingConnection);

  if (!index || !placement) return null;
  const links = placement.linkedEntities ?? [];
  const primary = links.find(link => link.entityId === placement.entityId);
  const additional = links.filter(link => link !== primary && visibleMeasurement(link));
  const readings = additional.filter(link => !diagnosticMeasurement(link));
  const diagnostics = additional.filter(diagnosticMeasurement);
  const showPrimary = placement.entityId && (!primary || visibleMeasurement(primary));
  const room = placement.roomId ? index.rooms.get(placement.roomId) : undefined;
  const floor = index.floors.get(placement.floorId);
  const buildingIssues = room?.buildingId ? index.issuesByAffected.get(room.buildingId) ?? [] : [];
  const light = placementLightEntity(placement.entityId, links);
  const lightProfile = placement.lightProfile;

  return (
    <div className="flex flex-col gap-4">
      <header>
        <h2 className="text-base font-semibold text-ink">{placement.name}</h2>
        <p className="text-xs text-ink-3">
          {[room && displayNameForNode(room.id, room.name, labelPreferences), floor && displayNameForNode(floor.id, floor.name, labelPreferences)].filter(Boolean).join(" · ")}
        </p>
        <Link href={`/equipment/${encodeURIComponent(placement.equipmentId)}`} scroll={false} className="mt-2 inline-flex min-h-8 items-center text-xs font-medium text-accent-text">Open full record</Link>
      </header>

      <EquipmentHaControls accountId={runtime.userId} key={placement.equipmentId} assetId={placement.equipmentId} />
      {showPrimary ? (
        <HaState entity={entity} link={primary} connection={connection}
          separateBattery={primary?.role === "battery_level" || primary?.deviceClass === "battery" || additional.some(link => link.role === "battery_level" || (link.deviceClass === "battery" && link.unit === "%"))} />
      ) : links.length === 0 && (
        <p className="rounded-md border border-line bg-surface-2 p-2 text-xs text-ink-2">No Home Assistant link.</p>
      )}
      {readings.length > 0 ? (
        <section aria-label="Sensor readings" className="rounded-md border border-line p-2">
          <h3 className="mb-2 text-xs font-medium text-ink-2">Sensor readings</h3>
          <Readings links={readings.slice(0, 4)} connection={connection} />
          {readings.length > 4 && <details>
            <summary className="cursor-pointer pt-2 text-xs font-medium text-accent-text">
              Show {readings.length - 4} more {readings.length === 5 ? "reading" : "readings"}
            </summary>
            <Readings links={readings.slice(4)} connection={connection} />
          </details>}
        </section>
      ) : null}

      {diagnostics.length > 0 && <details className="rounded-md border border-line px-3 py-2">
        <summary className="cursor-pointer text-xs font-medium text-ink">Device diagnostics ({diagnostics.length})</summary>
        <Readings links={diagnostics} connection={connection} />
      </details>}

      {light && (
        <section aria-label="Light profile" className="rounded-md border border-line px-3 py-2 text-xs">
          <h3 className="font-medium text-ink">Light profile</h3>
          <p className="mt-1 text-ink-2">
            {lightProfile?.source === "model"
              ? [
                  lightProfile.label,
                  lightProfile.warmLumens
                    ? `${lightProfile.warmLumens}–${lightProfile.lumens} lm`
                    : `${lightProfile.lumens} lm`,
                  lightProfile.referenceLengthM ? `per ${lightProfile.referenceLengthM} m` : null,
                  lightProfile.beamDeg && isSpotlightSymbol(placement.symbol) ? `${lightProfile.beamDeg}° beam` : null,
                ].filter(Boolean).join(" · ")
              : placement.symbol === "wifi_access_point" ? "Estimated status light" : "Estimated from fixture type"}
          </p>
        </section>
      )}

      <details className="rounded-md border border-line px-3 py-2">
        <summary className="cursor-pointer text-xs font-medium text-ink">Placement measurements</summary>
        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
          <Row label="X" value={`${placement.position[0].toFixed(3)} m`} />
          <Row label="Y" value={`${placement.position[1].toFixed(3)} m`} />
          <Row label="Z" value={`${placement.position[2].toFixed(3)} m`} />
          <Row label="Rotation" value={`${placement.rotationYDeg}°`} />
          <Row label="Mount" value={mountLabel(placement.mount)} />
          <Row
            label="Height above floor"
            value={`${placement.mount.height.toFixed(3)} m`}
          />
          {placement.symbol === "tree" ? (
            <Row label="Tree height" value={`${(placement.treeHeightM ?? 5).toFixed(1)} m`} />
          ) : null}
          {placement.symbol === "outdoor_wood_storage" && placement.equipmentSize ? (
            <Row
              label="Size"
              value={`${placement.equipmentSize.widthM} × ${placement.equipmentSize.depthM} × ${placement.equipmentSize.heightM} m`}
            />
          ) : null}
        </dl>
      </details>

      {placement.locationNote ? (
        <section>
          <h3 className="text-xs font-medium uppercase tracking-wide text-ink-3">
            Where it is
          </h3>
          <p className="mt-1 text-sm text-ink">{placement.locationNote}</p>
        </section>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void framePlacedEquipment(runtime, placement.id)}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-3"
        >
          <Focus aria-hidden="true" className="size-3.5" />
          Show me
        </button>
        <button
          type="button"
          onClick={() => void requestEditSwitch(runtime,()=>
            beginEdit({
              placementId: placement.id,
              equipmentId: placement.equipmentId,
              modelName: placement.modelName,
              modelId: placement.modelId,
              name: placement.name,
              category: placement.category,
              entityId: placement.entityId,
              physical: [...placement.position],
              rotationYDeg: placement.rotationYDeg,
              lightAim: placement.lightAim ?? null,
              solarPanel: placement.solarPanel ?? null,
              ledLengthM: placement.ledLengthM ?? null,
              detectionRangeM: placement.detectionRangeM ?? null,
              treeHeightM: placement.treeHeightM ?? null,
              equipmentSize: placement.equipmentSize ?? null,
              mount: placement.mount,
              floorId: placement.floorId,
              roomId: placement.roomId,
              surfaceId: placement.surfaceId,
              locationNote: placement.locationNote,
              photoId: placement.photoId,
              symbol: placement.symbol,
              dirty: false,
            }))
          }
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-3"
        >
          <Move3d aria-hidden="true" className="size-3.5" />
          Edit in 3D (E)
        </button>
      </div>

      <IssueList issues={buildingIssues} />
    </div>
  );
}

/** A saved link can exist before a single sample arrives. Only a connected live sample describes current state. */
function inspectorValue(
  entity: EntityState | undefined,
  link: PlacementLinkedEntity | undefined,
  connection: ConnectionState,
  freshness: StateClass,
): string {
  if (connection === "connecting" || connection === "idle") return "Waiting for Home Assistant";
  if (connection !== "open") return "Home Assistant disconnected";
  if (!entity) return "No reading yet";
  if (freshness === "unknown" || !entity.state.trim()) return "Unknown";
  const value = formatEquipmentReading(entity, link);
  return freshness === "stale" ? `${value} (stale)` : value;
}

function HaState({ entity, link, connection, separateBattery }: {
  entity: EntityState | undefined;
  link?: PlacementLinkedEntity;
  connection: ConnectionState;
  separateBattery: boolean;
}) {
  const now = useNow();
  const freshness = classifyState(entity, connection, now, link?.deviceClass);
  const battery = classifyBattery(entity?.battery);
  const showBattery = entity?.battery != null && battery !== "unknown" && (freshness === "live" || freshness === "stale");
  const batteryLabel = showBattery
    ? `${entity.battery}%${entity.batteryType ? ` (${entity.batteryType})` : ""}${freshness === "stale" ? " (stale)" : ""}`
    : "Unknown";
  return (
    <section aria-label="Home Assistant state" className="rounded-md border border-line bg-surface-2 p-3">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <Row label={link ? readableEntityName(link.name, link.entityId) : "State"} value={inspectorValue(entity, link, connection, freshness)} />
        {!separateBattery && (entity?.battery != null || entity?.batteryType) && <Row label="Battery" value={batteryLabel} />}
        {entity && <Row label="Last update" value={new Date(entity.lastUpdated).toLocaleString()} />}
      </dl>
      {!separateBattery && freshness === "live" && (battery === "low" || battery === "critical") && (
        <p className="mt-2 text-xs text-due">
          Battery {battery}. Replacing it is a recorded completion — telemetry coming back is not
          proof on its own.
        </p>
      )}
    </section>
  );
}

function mountLabel(mount: { kind: string; surfaceId?: string }): string {
  switch (mount.kind) {
    case "wall":
      return `wall · ${mount.surfaceId}`;
    case "ceiling":
      return `ceiling or eave · ${mount.surfaceId}`;
    case "free":
      return "free-standing";
    default:
      return "floor";
  }
}

function Readings({ links, connection }: { links: PlacementLinkedEntity[]; connection: ConnectionState }) {
  return <dl className="mt-2 grid grid-cols-[minmax(0,1fr)_minmax(0,auto)] gap-x-3 gap-y-2 text-xs">
    {links.map(link => <LinkedReading key={link.registryId ?? link.entityId} link={link} connection={connection} />)}
  </dl>;
}

function LinkedReading({ link, connection }: { link: PlacementLinkedEntity; connection: ConnectionState }) {
  const entity = useStore(haStore, (state) => readEntityState(state.entities, link));
  const now = useNow();
  const freshness = classifyState(entity, connection, now, link?.deviceClass);
  return (
    <>
      <dt className="min-w-0 break-words text-ink-3">{readableEntityName(link.name, link.entityId)}</dt>
      <dd className="m-0 text-right font-medium text-ink [overflow-wrap:anywhere]">{inspectorValue(entity, link, connection, freshness)}</dd>
    </>
  );
}
