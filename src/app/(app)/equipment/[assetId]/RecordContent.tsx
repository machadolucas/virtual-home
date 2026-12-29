import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { asset as equipmentTable } from "@/db/schema/assets";
import type { Route } from "next";
import { TabsPanel } from "@/ui/Tabs";
import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, MapPin } from "lucide-react";
import { bookingDateText, BOOKING_STATUS_PREFIX } from "@/features/maintenance/bookingSummary";
import { formatDate } from "@/features/maintenance/dueDate";
import { EquipmentManualCare } from "@/features/assets/EquipmentManualCare";
import { EquipmentCareProvider, EquipmentCareRecovery } from "@/features/assets/EquipmentCareSetup";
import { equipmentCare } from "@/server/documents/equipmentCare";
import { DocumentLink } from "@/features/documents/DocumentViewer";
import { recordedOutcome, recordedWhen } from "@/features/maintenance/recordedWork";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, EmptyState, Panel, StatusDot, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { pageContext } from "@/server/queries/settings/household";
import { listLocationOptions } from "@/server/queries/assets/list";
import { listSystemChoices } from "@/server/queries/assets/systemChoices";
import { equipmentHouseData } from "@/server/queries/equipmentHouse";
import { readAssetDetail, type TaskEntry } from "@/server/queries/assets/detail";
import { eligibleSpares, listEquipmentChoices } from "@/server/queries/assets/equipmentChoices";
import { listPartOptions } from "@/server/queries/inventory/list";
import {
  ASSET_STATUS_LABEL,
  ASSET_STATUS_TONE,
  CATEGORY_LABEL,
  CONSUMABLE_ROLE_LABEL,
  SYSTEM_KIND_LABEL,
} from "@/features/assets/labels";
import { installationDateLabel } from "@/features/assets/installationDate";
import { formatQuantity } from "@/features/inventory/units";
import { AssetCloseUpPhotos } from "@/features/assets/AssetCloseUpPhotos";
import { EquipmentManualUpload } from "@/features/assets/EquipmentManualUpload";
import { SavedManuals, SavedManualsProvider } from "@/features/assets/SavedManuals";
import { manualsForModel } from "@/server/documents/manualSharing";
import { NewProcedureButton } from "@/features/maintenance/NewProcedureButton";
import { AssetDocuments } from "@/features/assets/AssetDocuments";
import { ServiceRecordCreator } from "@/features/documents/ServiceRecordCreator";
import { equipmentModels, reportedProducts } from "@/server/queries/assets/haProduct";
import { readModelGroups } from "@/server/queries/assets/modelGroups";
import type { EquipmentFormInitial } from "../EquipmentForm";
import { EquipmentEditButton, EquipmentEditContent, EquipmentEditMode } from "../EquipmentEditMode";
import { EquipmentTabs, EquipmentTabShortcut, ManualCareShortcut } from "../EquipmentTabs";
import { ConsumablesEditor } from "./ConsumablesEditor";
import { ShareSupply } from "./ShareSupply";
import { StockAmountDialog } from "@/features/inventory/StockAmountDialog";
import { supplyMatchCounts } from "@/server/queries/assets/supplyMatches";
import { BatteryReminder } from "./BatteryReminder";
import { batteryDisplay } from "@/features/assets/battery";
import { readBatteryReminders } from "@/server/queries/assets/batteryReminders";
import { LinksPanel } from "./LinksPanel";
import { equipmentRoomDifferences } from "@/server/queries/assets/roomDifferences";
import { AddLinkDialog } from "./AddLinkDialog";
import { AddUnitToSystem } from "./AddUnitToSystem";
import { ReplaceFlow, RetireButton } from "./ReplaceFlow";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ assetId: string }>;
}): Promise<Metadata> {
  const { assetId } = await params;
  await requireSessionPage(`/equipment/${assetId}`);
  const { db } = getDb();
  const unit = db.select({ name: equipmentTable.name }).from(equipmentTable).where(eq(equipmentTable.id, assetId)).get();
  return { title: unit?.name ?? "Equipment not found" };
}

/**
 * `/equipment/[assetId]` — one unit: what it is, where it is, what it eats, what watches it, and
 * everything that was ever done to it.
 *
 * The history panel shows completions from the whole replacement chain and marks the ones that
 * belong to an earlier unit. That is the honest presentation: the appliance has an eleven-year
 * service record, and the box currently bolted to the wall has had two of those years.
 */
export default async function EquipmentDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ assetId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { assetId } = await params;
  const session = await requireSessionPage(`/equipment/${assetId}`);
  const query = await searchParams;
  const editing = firstValue(query["edit"]) === "1";

  const { db, household, today, nowMs } = pageContext();
  const detail = readAssetDetail(db, assetId, {
    today,
    nowMs,
    batteryThresholdPct: household.batteryThresholdPct,
    batteryStaleHours: household.batteryStaleHours,
  });
  if (detail === null) return <p role="status">This record is unavailable. It may have been removed. Close this view to continue.</p>;

  const { asset } = detail;
  const reported = reportedProducts(db, asset.id).get(asset.id);
  const models = asset.status === "installed" && !asset.isVirtual && !asset.replacedByAssetId
    ? equipmentModels(db) : undefined;
  const matchingModel = models?.get(asset.id)?.key
    ? readModelGroups(db, models).find(group => group.assetIds.includes(asset.id)) : null;
  const { symbols, destinations } = equipmentHouseData(db, [asset.id]);
  const mapDestination = destinations.get(asset.id);
  const differentRoom = asset.locationId && mapDestination?.selection.kind === "equipment"
    ? equipmentRoomDifferences(db, [asset.id]).get(asset.id) : null;

  const combinesRecordedRoom = mapDestination?.recordedRoomLocationId === asset.locationId && Boolean(detail.locationPath);
  const mappedLocation = asset.locationId === null ? detail.mappedLocation : null;
  const mapLabel = differentRoom ? `Locate in House · ${differentRoom.mappedPath}`
    : combinesRecordedRoom || (mappedLocation && mapDestination?.selection.kind === "room")
    ? `Show room in House · ${detail.locationPath}`
    : mappedLocation?.levelOnly ? `Locate equipment in House · Map level · ${mappedLocation.name}`
    : mappedLocation ? `Locate equipment in House · ${detail.locationPath}` : mapDestination?.label;
  const currentPlans = detail.plans.filter(plan => !plan.hasClosedOneTimeTask);
  const waitingPlans = currentPlans.filter(plan => plan.needsSetup);
  const otherPlans = currentPlans.filter(plan => !plan.needsSetup);
  const singleWaitingPlan = waitingPlans.length === 1 ? waitingPlans[0] : undefined;
  const nextTask = detail.openTasks[0];
  const manuals = detail.documents.filter(document => document.role === "manual");
  const singleManual = manuals.length === 1 ? manuals[0] : undefined;
  const care = manuals.some(file => file.mime === "application/pdf") && asset.status === "installed"
    ? equipmentCare(db, asset.id) : null;
  const addWork = asset.status === "installed" && (
    <Link href={{ pathname: "/tasks/new", query: { equipment: asset.id } }} scroll={false}
      className={buttonClasses({ variant: "secondary", size: "sm" })}>
      Add work
    </Link>
  );
  const scheduleMaintenance = asset.status === "installed" && (
    <Link href={{ pathname: "/plans/new", query: { equipment: asset.id } }} scroll={false}
      className={buttonClasses({ variant: "secondary", size: "sm" })}>
      {waitingPlans.length ? "Create another schedule" : "Schedule maintenance"}
    </Link>
  );
  const isActiveUnit = asset.status === "installed" || asset.status === "planned";
  const canReplace = asset.replacedByAssetId === null;
  const matches = asset.status === "installed" && canReplace && !asset.isVirtual && detail.consumables.length
    ? supplyMatchCounts(db, asset.id, models) : new Map<string, number>();
  const missingConnections = isActiveUnit && canReplace
    ? detail.haLinks.filter(link => link.linkState === "missing").length : 0;
  const hasHomeAssistant = missingConnections > 0 ||
    detail.haLinks.some(link => link.linkState === "active" || link.linkState === "renamed");
  const reminders = readBatteryReminders(db, asset.id, detail.haLinks);
  const separateRules = detail.conditionRules.filter(rule =>
    !reminders.some(item => item.rule?.id === rule.id || (!item.rule && item.disabledRule?.id === rule.id)));
  const systemReview = isActiveUnit && canReplace ? {
    accountId: session.user.id,
    systems: listSystemChoices(db).map(({ memberAssetIds, ...system }) => ({
      ...system,
      memberCount: memberAssetIds.length,
      memberAssetIds: memberAssetIds.includes(asset.id) ? [asset.id] : [],
    })),
    rows: [{
      id: asset.id,
      name: asset.name,
      locationPath: detail.locationPath,
      houseSymbol: symbols.get(asset.id) ?? null,
      hidden: false,
    }],
  } : null;
  const savedManuals = models ? manualsForModel(db, asset.id, models) : [];
  const hasKnownDetails = asset.installedOn !== null || asset.installedOnPrecision === "unknown" ||
    asset.removedOn !== null || asset.warrantyUntil !== null || asset.expectedLifeYears !== null ||
    asset.purchasePriceCents !== null || asset.serialNumber !== null || !!asset.productCode || !!reported;
  const hasLocationNotes = Boolean(asset.notes) || detail.closeUpPhotos.length > 0;
  const photos = (
    <AssetCloseUpPhotos
      assetId={asset.id}
      photos={detail.closeUpPhotos.map(({ linkId, id, caption, originalFilename, width, height }) => ({
        linkId, id, caption, originalFilename, width, height,
      }))}
    />
  );

  const equipmentChoices = listEquipmentChoices(db);
  const editForm = {
    initial: { ...toFormInitial(detail), editAccountId: session.user.id },
    reported,
    mappedLocation: detail.mappedLocation,
    locations: listLocationOptions(db).map((location) => ({
      value: location.id,
      label: location.name,
      hint: location.parentName ?? location.kind,
    })),
    parents: equipmentChoices
      .filter((option) => option.id !== assetId)
      .map((option) => ({
        value: option.id,
        label: option.name,
        hint: option.locationName ?? undefined,
      })),
    parts: listPartOptions(db).map((part) => ({
      value: part.id,
      label: part.name,
      hint: part.spec ?? part.unit,
      unit: part.unit,
      trackingMode: part.trackingMode,
      isKit: part.isKit,
    })),
    systems: [], // The edit form manages the record. Systems owns its membership.
  };

  return (
    <EquipmentCareProvider key={JSON.stringify([assetId, session.user.id])} accountId={session.user.id} unitId={assetId}>
    <EquipmentEditMode initialEditing={editing} updatedAtMs={asset.updatedAtMs}>
    <PageScroll>
      <EquipmentEditContent form={editForm}>
      <PageHeader
        focusTitle
        eyebrow={CATEGORY_LABEL[asset.category]}
        title={asset.name}
        description={[asset.manufacturer, asset.modelName].filter(Boolean).join(" · ") || undefined}
        actions={
          <>
            <Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>
              <ArrowLeft aria-hidden="true" className="size-4" />
              All equipment
            </Link>
            <EquipmentEditButton />
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone={ASSET_STATUS_TONE[asset.status]}>{ASSET_STATUS_LABEL[asset.status]}</Badge>
          {asset.isVirtual ? <Badge tone="neutral">Software</Badge> : null}
          {!combinesRecordedRoom && !mappedLocation && (detail.locationPath || !mapDestination) && (
            <span className="text-xs text-ink-3">{differentRoom ? `Filed in · ${differentRoom.assignedPath}` : detail.locationPath ?? "No location recorded"}</span>
          )}
          {mapDestination && (
            <Link href={mapDestination.href as Route}
              className="inline-flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-line px-2.5 text-xs font-medium text-accent-text hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring md:min-h-8">
              <MapPin aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{mapLabel}</span>
            </Link>
          )}
          {matchingModel && (
            <Link href={{ pathname: "/equipment", query: { model: matchingModel.value } }}
              title={[matchingModel.label, matchingModel.hint].filter(Boolean).join(" · ")}
              className="inline-flex min-h-11 items-center text-xs font-medium text-accent-text underline underline-offset-4 md:min-h-8">
              View {matchingModel.assetIds.length} matching units
            </Link>
          )}
          {detail.battery === null ? null : (
            <span className="flex items-center gap-1.5">
              <StatusDot kind={detail.battery.status} label={null} />
              <span className="vh-tnum text-xs font-medium text-ink-2">
                {detail.battery.label}
              </span>
            </span>
          )}
        </div>
      </PageHeader>

        <SavedManualsProvider key={JSON.stringify([assetId, session.user.id])} accountId={session.user.id}
          assetId={assetId} manuals={savedManuals}>
        <EquipmentTabs key={assetId} assetId={assetId}>
          <TabsPanel value="overview" className="flex flex-col gap-4 pt-4">
          {!care?.items.length && <EquipmentCareRecovery />}
          {detail.replacedBy === null ? null : (
            <Panel title="This unit is no longer in service">
              <p className="max-w-prose text-sm leading-6 text-ink-2">
                It was replaced by{" "}
                <Link
                  href={`/equipment/${detail.replacedBy.id}`}
                  className="font-medium text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
                >
                  {detail.replacedBy.name}
                </Link>
                {detail.replacement === null ? "" : ` on ${detail.replacement.replacedOn}`}. Its
                service history stays here, on the unit that was actually serviced.
              </p>
            </Panel>
          )}

          {(nextTask || waitingPlans.length > 0 || manuals.length > 0 || hasHomeAssistant || detail.replaces) && (
            <Panel title="Quick access">
              <ul className="space-y-2">
                {nextTask && (
                  <li className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="text-xs font-medium text-ink-3">Next open task</span>
                    <Link href={`/tasks/${nextTask.id}`} scroll={false}
                      aria-describedby={`next-work-due-${nextTask.id}${nextTask.booking ? ` next-work-visit-${nextTask.id}` : ""}`}
                      className="inline-flex min-h-11 min-w-0 max-w-full items-center text-sm font-medium text-accent-text underline underline-offset-2 [overflow-wrap:anywhere] md:min-h-8">
                      {nextTask.title}
                    </Link>
                    <span id={`next-work-due-${nextTask.id}`} className="text-xs text-ink-3">Due {formatDate(nextTask.dueDate)}</span>
                    {nextTask.booking && <BookingSummary booking={nextTask.booking} id={`next-work-visit-${nextTask.id}`} />}
                    {detail.openTasks.length > 1 && <EquipmentTabShortcut tab="maintenance">All open tasks</EquipmentTabShortcut>}
                  </li>
                )}
                {!nextTask && singleWaitingPlan && <li><PlanSetupLink plan={singleWaitingPlan} /></li>}
                {!nextTask && waitingPlans.length > 1 && <li>
                  <EquipmentTabShortcut tab="maintenance">View {waitingPlans.length} schedules waiting for a starting point</EquipmentTabShortcut>
                </li>}
                {singleManual && (
                  <li className="flex flex-wrap items-baseline gap-x-3">
                    <span className="text-xs font-medium text-ink-3">Manual</span>
                    <DocumentLink document={singleManual} equipmentId={asset.id} className="inline-flex min-h-11 min-w-0 max-w-full items-center text-sm font-medium text-accent-text underline underline-offset-2 [overflow-wrap:anywhere] md:min-h-8" />
                  </li>
                )}
                {manuals.length > 1 && (
                  <li><EquipmentTabShortcut tab="documents">View manuals ({manuals.length})</EquipmentTabShortcut></li>
                )}
                {care && <EquipmentManualCare care={care} db={db} accountId={session.user.id} unitId={asset.id}
                    today={today} nowMs={nowMs} tz={household.timezone} />}
                {hasHomeAssistant && (
                  <li>
                    <EquipmentTabShortcut tab="connections">
                      {missingConnections > 0
                        ? `Review ${missingConnections} missing ${missingConnections === 1 ? "connection" : "connections"}`
                        : "Home Assistant"}
                    </EquipmentTabShortcut>
                  </li>
                )}
                {detail.replaces && (
                  <li className="flex flex-wrap items-baseline gap-x-3">
                    <span className="text-xs font-medium text-ink-3">Previous unit</span>
                    <Link href={`/equipment/${detail.replaces.id}`}
                      className="inline-flex min-h-11 min-w-0 max-w-full items-center text-sm font-medium text-accent-text underline underline-offset-2 [overflow-wrap:anywhere] md:min-h-8">
                      {detail.replaces.name}
                    </Link>
                  </li>
                )}
              </ul>
            </Panel>
          )}
          {(isActiveUnit || manuals.length === 0 || detail.instructions.length > 0 || detail.fileInstructions.length > 0) && (
            <Panel title="Equipment paperwork and tasks">
              <SavedManuals />
              {detail.instructions.length > 0 && (
                <div className="mb-3">
                  <h3 className="text-sm font-medium">Instructions for this equipment</h3>
                  <ul aria-label="Instructions for this equipment">
                    {detail.instructions.map(instruction => (
                      <li key={instruction.id} className="flex flex-wrap items-baseline gap-x-2">
                        <Link href={`/procedures/${instruction.id}`} scroll={false} prefetch={false}
                          className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text underline underline-offset-2 [overflow-wrap:anywhere] md:min-h-8">
                          {instruction.title}
                        </Link>
                        <span className="text-xs text-ink-3">{instruction.publishedVersion === null ? "Draft" : `Published · v${instruction.publishedVersion}`}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {detail.fileInstructions.length > 0 && (
                <div className="mb-3">
                  <h3 id={`equipment-file-instructions-${asset.id}`} className="text-sm font-medium">Instructions from linked files</h3>
                  <ul aria-labelledby={`equipment-file-instructions-${asset.id}`}>
                    {detail.fileInstructions.map(item => (
                      <li key={item.id} className="flex flex-wrap items-baseline gap-x-2">
                        <Link href={{ pathname: `/procedures/${item.id}`, query: { fromEquipment: asset.id } }} scroll={false} prefetch={false}
                          className="inline-flex min-h-11 max-w-full items-center text-sm font-medium text-accent-text underline underline-offset-2 [overflow-wrap:anywhere] md:min-h-8">
                          {item.title}
                        </Link>
                        <span className="max-w-full text-xs text-ink-2 [overflow-wrap:anywhere]">
                          {item.fileName}{item.pageFrom !== null && (item.pageTo !== null && item.pageTo > item.pageFrom
                            ? ` · pages ${item.pageFrom}–${item.pageTo}` : ` · page ${item.pageFrom}`)}
                          {item.additionalReferences > 0 && ` · ${item.additionalReferences} more ${item.additionalReferences === 1 ? "reference" : "references"}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {manuals.length === 0 && <EquipmentManualUpload assetId={asset.id} accountId={session.user.id} />}
                {isActiveUnit && <NewProcedureButton accountId={session.user.id} equipment={{ id: asset.id, name: asset.name }} />}
                {scheduleMaintenance}
                {addWork}
                {isActiveUnit && canReplace && !detail.haLinks.length && <AddLinkDialog key={session.user.id + ":" + asset.id} assetId={asset.id}
                  accountId={session.user.id} links={[]} overview />}
              </div>
            </Panel>
          )}

          {hasLocationNotes ? (
            <Panel title="Location notes and photos">
              <div className="flex flex-col gap-3">
                {asset.notes && <p className="max-w-prose whitespace-pre-line text-sm leading-6 text-ink-2">{asset.notes}</p>}
                {photos}
              </div>
            </Panel>
          ) : photos}

          {hasKnownDetails && (
            <Panel title="Recorded details">
              <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
                {(asset.installedOn !== null || asset.installedOnPrecision === "unknown") &&
                  <Detail term="Installed" value={installationDateLabel(asset)} />}
                {asset.removedOn !== null && <Detail term="Removed" value={asset.removedOn} />}
                {asset.warrantyUntil !== null && (
                  <Detail term="Warranty" value={asset.warrantyUntil}>
                    {asset.warrantyUntil < today ? "Expired." : undefined}
                  </Detail>
                )}
                {asset.expectedLifeYears !== null && <Detail term="Expected life" value={`${asset.expectedLifeYears} years`} />}
                {asset.purchasePriceCents !== null && <Detail term="Purchase price" value={`${(asset.purchasePriceCents / 100).toFixed(2)} ${asset.currency ?? "EUR"}`} />}
                {asset.productCode && <Detail term="Product code" value={asset.productCode} />}
                {asset.serialNumber && <Detail term="Serial number" value={asset.serialNumber} />}
              </dl>
              {reported && (
                <section aria-label="Product details from Home Assistant" className="space-y-2 rounded-md bg-surface-2 p-3">
                  <h3 className="text-xs font-medium text-ink-2">From Home Assistant</h3>
                  <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
                    {reported.manufacturer && <Detail term="Manufacturer" value={reported.manufacturer} />}
                    {reported.modelName && <Detail term="Model" value={reported.modelName} />}
                    {reported.modelCode && <Detail term="Model code" value={reported.modelCode} />}
                    {reported.serialNumber && <Detail term="Serial number" value={reported.serialNumber} />}
                  </dl>
                </section>
              )}
            </Panel>
          )}

          {(canReplace || isActiveUnit) && (
            <details className="rounded-md border border-line bg-surface">
              <summary className="min-h-11 cursor-pointer rounded-md px-3 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
                {isActiveUnit ? "Replace or take out of service" : "Replacement options"}
              </summary>
              <div className="flex flex-wrap items-center gap-3 px-3 pb-3">
                {canReplace && (
                  <ReplaceFlow
                    key={JSON.stringify([asset.id, session.user.id])}
                    assetId={asset.id}
                    accountId={session.user.id}
                    updatedAtMs={asset.updatedAtMs}
                    assetName={asset.name}
                    systems={isActiveUnit ? detail.systems.filter(row => row.status === "active")
                      .map(({ id, name, kind, role, updatedAtMs }) => ({ id, name, kind, role, updatedAtMs })) : []}
                    category={asset.category}
                    today={today}
                    spares={eligibleSpares(equipmentChoices, asset.id)
                      .sort((a, b) => Number(b.status === "planned") - Number(a.status === "planned") ||
                        Number(b.category === asset.category) - Number(a.category === asset.category))
                      .map(spare => ({
                        value: spare.id,
                        label: spare.name,
                        updatedAtMs: spare.updatedAtMs,
                        installed: spare.status === "installed",
                        hasAssignedLocation: spare.hasAssignedLocation,
                        hint: [spare.status === "planned" ? "Planned" : "In service", CATEGORY_LABEL[spare.category],
                          spare.manufacturer, spare.modelName, spare.locationName].filter(Boolean).join(" · "),
                      }))}
                    alreadyReplaced={false}
                  />
                )}
                {isActiveUnit && <RetireButton assetId={asset.id} assetName={asset.name} today={today} />}
              </div>
            </details>
          )}
          </TabsPanel>
          <TabsPanel value="maintenance" className="flex flex-col gap-4 pt-4">
          <Panel
            title="Scheduled work"
          >
            <div className="mb-3 flex flex-wrap gap-2 empty:hidden">
              {addWork && <>{scheduleMaintenance}{addWork}</>}
              <ManualCareShortcut count={care?.items.length ?? 0} />
            </div>
            {detail.openTasks.length === 0 ? (
              waitingPlans.length === 0 && <p className="text-sm text-ink-2">No open tasks for this equipment.</p>
            ) : (
              <ul aria-label="Open tasks" className="flex flex-col divide-y divide-line">
                {detail.openTasks.map(task => {
                  const waiting = task.blockedReason !== null || task.serviceBookingId !== null;
                  const tone = waiting ? "blocked" : task.dueDate < today ? "overdue" : task.dueDate === today ? "due" : "neutral";
                  const status = waiting ? "Waiting"
                    : task.dueDate < today ? "Overdue" : task.dueDate === today ? "Due today" : "Upcoming";
                  return (
                    <li key={task.id}>
                      <Link href={`/tasks/${task.id}`} aria-label={task.title} aria-describedby={`work-date-${task.id} work-status-${task.id}${task.booking ? ` work-visit-${task.id}` : ""}`} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-2 hover:underline">
                        <span className="min-w-0 flex-1 text-sm font-medium text-accent-text">{task.title}</span>
                        <span id={`work-date-${task.id}`} className="vh-tnum text-xs text-ink-2">Due <time dateTime={task.dueDate}>{formatDate(task.dueDate)}</time></span>
                        <span id={`work-status-${task.id}`}><Badge tone={tone} size="sm">{status}</Badge></span>
                      </Link>
                      {task.booking && <BookingSummary booking={task.booking} id={`work-visit-${task.id}`} />}
                    </li>
                  );
                })}
              </ul>
            )}
            {waitingPlans.length > 0 && (
              <div className="mt-3 border-t border-line pt-3">
                <h3 className="text-sm font-medium">Waiting for a starting point</h3>
                <ul>
                  {waitingPlans.map(plan => <li key={plan.id} className="flex flex-wrap items-baseline gap-x-3">
                    <PlanSetupLink plan={plan} />
                    <span className="text-xs text-ink-2">{plan.ruleText}</span>
                  </li>)}
                </ul>
              </div>
            )}
            {otherPlans.length > 0 && (
              <details className="mt-3 border-t border-line pt-2" open={detail.openTasks.length === 0}>
                <summary className="cursor-pointer py-2 text-sm font-medium text-ink">Maintenance plans ({otherPlans.length})</summary>
                <ul className="flex flex-col gap-2 pb-2">
                  {otherPlans.map(plan => (
                    <li key={plan.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <Link href={`/plans/${plan.id}`} className="text-sm font-medium text-accent-text hover:underline">{plan.title}</Link>
                      <span className="text-xs text-ink-2">{plan.ruleText}</span>
                      {plan.status !== "active" && <Badge tone="neutral" size="sm" className="capitalize">{plan.status}</Badge>}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {detail.pastOneTimeWork.length > 0 && (
              <details className="mt-3 border-t border-line pt-2">
                <summary className="cursor-pointer py-2 text-sm font-medium text-ink">Past one-time work ({detail.pastOneTimeWork.length})</summary>
                <ul className="divide-y divide-line">
                  {detail.pastOneTimeWork.map(task => {
                    const receipt = task.status === "completed" ? task.receipt : null;
                    const outcome = receipt ? recordedOutcome(receipt.outcome, receipt.voidedAtMs)
                      : task.status === "skipped" ? "Skipped" : task.status === "cancelled" ? "Cancelled" : "Closed";
                    return (
                      <li key={task.planId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                        <Link href={receipt ? `/history/completions/${receipt.id}` : `/tasks/${task.id}`}
                          scroll={false} className="text-sm text-accent-text hover:underline">
                          {task.title}
                          <span className="block text-xs text-ink-2">{outcome}{receipt && ` · ${recordedWhen(
                            receipt.completedAtPrecision, receipt.completedLocalDate, receipt.completedAtMs, household.timezone,
                          )}`}</span>
                        </Link>
                        <Link href={`/plans/${task.planId}`} scroll={false} className="text-xs text-accent-text hover:underline">
                          View plan<span className="sr-only"> for {task.title}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </details>
            )}
          </Panel>

          <Panel
            title="What it consumes"
            subtitle="Choose these saved quantities when adding supplies to work on this unit."
            actions={
              <ConsumablesEditor
                assetId={asset.id}
                accountId={session.user.id}
                initial={detail.consumables.map((line) => ({
                  partId: line.partId,
                  partName: line.partName,
                  role: line.role,
                  qtyMilli: line.qtyMilli,
                  notes: line.notes,
                  unit: line.unit,
                  isKit: line.isKit,
                }))}
                partOptions={editForm.parts}
              />
            }
          >
            {detail.consumables.length === 0 ? (
              <p className="text-sm text-ink-3">
                Save the batteries, filters or other supplies this unit uses, with the amount needed for one change.
              </p>
            ) : (
              <ul className="flex list-none flex-col divide-y divide-line">
                {detail.consumables.map((line, index) => (
                  <li key={line.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
                    <Badge tone="neutral" size="sm">
                      {CONSUMABLE_ROLE_LABEL[line.role]}
                    </Badge>
                    <span className="vh-tnum text-sm font-medium text-ink">
                      {formatQuantity(line.qtyMilli, line.unit, line.isKit)}
                    </span>
                    <Link
                      href={`/supplies/${line.partId}`}
                      className="text-sm text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
                    >
                      {line.partName}
                    </Link>
                    {line.archivedAtMs !== null ? <Badge tone="neutral" size="sm">Archived</Badge>
                      : line.stockMode === "not_stocked" ? <span className="text-xs text-ink-3">Parts list only</span>
                      : <span className="vh-tnum text-xs text-ink-3">
                        {formatQuantity(line.onHandMilli, line.unit, line.isKit)} on hand
                      </span>}
                    {line.archivedAtMs === null && line.stockMode === "stocked" && line.onHandMilli < line.qtyMilli ? (
                      <Badge tone="due" size="sm">
                        Not enough for one change
                      </Badge>
                    ) : null}
                    {line.notes && <p className="w-full whitespace-pre-wrap text-sm text-ink-2 [overflow-wrap:anywhere]">{line.notes}</p>}
                    {asset.status === "installed" && canReplace && !asset.isVirtual &&
                      line.archivedAtMs === null && line.stockMode === "stocked" &&
                      detail.consumables.findIndex(entry => entry.partId === line.partId) === index && (
                        <StockAmountDialog mode="count" fromEquipmentId={asset.id} accountId={session.user.id}
                          partId={line.partId} partName={line.partName} unit={line.unit} isKit={line.isKit}
                          trackingMode={line.trackingMode} shelfMilli={line.onHandMilli} lots={line.lots} />
                      )}
                    {!!matches.get(line.id) && <ShareSupply accountId={session.user.id} sourceAssetId={asset.id}
                      consumableId={line.id} partName={line.partName} eligibleCount={matches.get(line.id)!} />}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          </TabsPanel>
          <TabsPanel value="documents" forceMount className="flex flex-col gap-4 pt-4 data-[state=inactive]:hidden">
          <Panel
            title="Manuals & documents"
            subtitle="Read manuals, view photos and keep service paperwork with this equipment."
          >
            <SavedManuals />
            <AssetDocuments
              assetId={asset.id}
              accountId={session.user.id}
              documents={detail.documents.map((document) => ({
                linkId: document.linkId,
                id: document.id,
                originalFilename: document.originalFilename,
                caption: document.caption,
                byteSize: document.byteSize,
                mime: document.mime,
                hasWebCopy: document.hasWebCopy,
                role: document.role,
              }))}
            />
          </Panel>
            <Panel title="Service records">
              <ServiceRecordCreator equipmentId={asset.id} />
              {detail.serviceDocuments.length > 0 && <ul className="mt-3 divide-y divide-line">
                {detail.serviceDocuments.map((document) => (
                  <li key={document.id} className="py-2">
                    <Link href={`/documents/${document.id}`} scroll={false} className="text-sm font-medium text-accent-text underline">
                      {document.name}
                    </Link>
                    {document.info && <p className="line-clamp-2 break-words text-sm text-ink-3">{document.info}</p>}
                  </li>
                ))}
              </ul>}
            </Panel>

          </TabsPanel>
          <TabsPanel value="connections" className="flex flex-col gap-4 pt-4">
          <Panel title="Home Assistant">
            <LinksPanel key={JSON.stringify([asset.id, session.user.id])}
              canAdd={isActiveUnit && canReplace}
              focusedLinkId={firstValue(query["tab"]) === "connections" ? firstValue(query["link"]) : undefined}
              assetId={asset.id}
              links={detail.haLinks.map((link) => ({
                id: link.id,
                linkKind: link.linkKind,
                haDeviceId: link.haDeviceId,
                linkStateChangedAtMs: link.linkStateChangedAtMs,
                role: link.role,
                linkState: link.linkState,
                entityId: link.entityId,
                entityIdSnapshot: link.entityIdSnapshot,
                entityName: link.entityName,
                haDeviceName: link.haDeviceName,
                haEntityRegistryId: link.haEntityRegistryId,
                state: link.state,
                unitOfMeasurement: link.unitOfMeasurement,
                notes: link.notes,
              }))}
              accountId={session.user.id}
            />
          </Panel>

          {reminders.length > 0 && (
            <Panel title="Battery reminders" actions={
              <Link href="/settings/home-assistant#ha-rules" prefetch={false} scroll={false}
                className="inline-flex min-h-11 items-center text-sm text-accent-text hover:underline">All rules</Link>
            }>
              <ul aria-label="Battery reminders" className="divide-y divide-line">
                {reminders.map(item => {
                  const { rule } = item;
                  const selectedRule = rule ?? item.disabledRule;
                  const scope = rule?.scope === "entity" ? "This reading" :
                    rule?.scope === "asset" ? "Equipment" : "Whole house";
                  const level = batteryDisplay({
                    rawState: item.state, lastUpdatedMs: item.stateLastUpdatedMs, nowMs, isStale: item.isStale,
                    thresholdPct: rule?.thresholdPct ?? household.batteryThresholdPct, staleHours: household.batteryStaleHours,
                  });
                  return (
                    <li key={item.registryId} className="space-y-1 py-2 text-sm [overflow-wrap:anywhere]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">{item.name}</span>
                        <Badge tone={level.status} size="sm">{level.label}</Badge>
                      </div>
                      {item.name !== item.entityId && <p className="text-xs text-ink-3">{item.entityId}</p>}
                      {item.ownership === "shared" ? <p>Shared reading. Check which equipment is linked before setting a reminder.</p>
                        : item.ownership === "other" ? <p>Tasks for this reading go to {item.ownerName}.</p>
                        : !item.eligible ? <p>Check this reading’s availability in Home Assistant.</p> : null}
                      {rule && <p className="text-xs leading-5 text-ink-2">
                        {scope} · At or below {rule.thresholdPct ?? household.batteryThresholdPct}% for{" "}
                        {rule.sustainMinutes ?? household.batterySustainMinutes} min. Clear at or above{" "}
                        {rule.clearThresholdPct ?? household.batteryClearPct}% for{" "}
                        {rule.clearSustainMinutes ?? household.batteryClearSustainMinutes} min.
                      </p>}
                      {selectedRule?.defaultPartName && (
                        <p className="text-xs text-ink-2">Fallback supply · {selectedRule.defaultPartName}</p>
                      )}
                      {selectedRule ? (
                        <Link href={{ pathname: "/settings/home-assistant", hash: "rule-" + selectedRule.id }}
                          prefetch={false} scroll={false} className="inline-flex min-h-11 items-center text-sm text-accent-text hover:underline">
                          {rule ? "Manage" : "Off · Review"} {selectedRule.name}
                        </Link>
                      ) : item.ownership === "this" && item.eligible && asset.status === "installed" && canReplace && (
                        <BatteryReminder address={item.entityId} review={{
                          expectedAccountId: session.user.id, assetId: asset.id, assetName: asset.name,
                          deviceId: item.deviceId, registryId: item.registryId,
                          low: household.batteryThresholdPct, clear: household.batteryClearPct,
                          sustain: household.batterySustainMinutes, recovery: household.batteryClearSustainMinutes,
                        }} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </Panel>
          )}

          {separateRules.length > 0 && (
            <Panel title="Equipment rules">
              <ul className="divide-y divide-line">
                {separateRules.map(rule => (
                  <li key={rule.id} className="py-2 text-sm [overflow-wrap:anywhere]">
                    <Link href={{ pathname: "/settings/home-assistant", hash: "rule-" + rule.id }} prefetch={false} scroll={false}
                      className="inline-flex min-h-11 items-center text-accent-text hover:underline">{rule.name}</Link>
                    <p className="text-xs text-ink-2">
                      {rule.kind === "low_battery" ? rule.enabled ? "On · Equipment rule" : "Off"
                        : "Saved only · This type cannot open tasks yet"}
                      {rule.defaultPartName && ` · Fallback supply ${rule.defaultPartName}`}
                    </p>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          {(systemReview || detail.systems.length > 0) && (
            <Panel
              title="Systems it belongs to"
              actions={systemReview && (
                <AddUnitToSystem key={JSON.stringify([asset.id, session.user.id])} review={systemReview} />
              )}
            >
              {detail.systems.length === 0 ? (
                <p className="text-sm text-ink-3">No systems linked.</p>
              ) : (
                <ul aria-label="Linked systems" aria-live="polite" className="flex list-none flex-wrap gap-2">
                  {detail.systems.map((system) => (
                    <li key={system.id} className="min-w-0">
                      <Link
                        href={`/equipment/systems?system=${encodeURIComponent(system.id)}`}
                        className="inline-flex min-h-11 max-w-full flex-wrap items-center gap-x-2 rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-sm text-ink-2 [overflow-wrap:anywhere] hover:bg-surface-3 md:min-h-8"
                      >
                        <span className="font-medium text-ink">{system.name}</span>
                        <span className="text-xs text-ink-3">
                          {SYSTEM_KIND_LABEL[system.kind as keyof typeof SYSTEM_KIND_LABEL]}
                          {system.role === null ? "" : ` · ${system.role}`}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}

          </TabsPanel>
          <TabsPanel value="history" className="flex flex-col gap-4 pt-4">
          <Panel
            flush
            title="What was actually done"
            subtitle={
              detail.chainNames.length > 1
                ? "Includes work recorded on other units in the replacement chain."
                : "Completions recorded against this unit."
            }
            footer={
              detail.chainNames.length > 1
                ? `Replacement chain: ${detail.chainNames.map((entry) => entry.name).join(" → ")}`
                : undefined
            }
          >
            {detail.completions.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  title="Nothing recorded yet"
                  description="A completion appears here when somebody says the work is done. Nothing else writes one."
                  note="Setting up a schedule writes an anchor date, not a completion. Telemetry recovering is not proof of maintenance either."
                />
              </div>
            ) : (
              <ul className="flex list-none flex-col">
                {detail.completions.map((entry) => (
                  <li
                    key={entry.id}
                    className="flex flex-col gap-1 border-b border-line px-4 py-3 last:border-b-0 sm:flex-row sm:items-baseline sm:gap-4"
                  >
                    <span className="vh-tnum w-28 shrink-0 text-sm text-ink-2">
                      {recordedWhen(entry.completedAtPrecision, entry.completedLocalDate, entry.completedAtMs, household.timezone)}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-2">
                        <Link className="inline-flex min-h-11 max-w-full items-center text-sm text-accent-text hover:underline [overflow-wrap:anywhere] md:min-h-7" href={`/history/completions/${entry.id}`}>{entry.title}</Link>
                        <Badge tone={entry.voidedAtMs !== null ? "overdue" : "neutral"} size="sm">
                          {recordedOutcome(entry.outcome, entry.voidedAtMs)}
                        </Badge>
                        <span className="min-w-0 max-w-full basis-full text-xs text-ink-3 sm:basis-auto">
                          {entry.professional ? <>
                            Performed by <EquipmentProviderLink id={entry.professional.id} name={entry.professional.name} />
                            {entry.professional.archivedAtMs !== null && " (archived provider)"}
                            {entry.professional.loggedBy && ` · logged by ${entry.professional.loggedBy}`}
                          </> : entry.who}
                        </span>
                        {entry.relatedUnit ? (
                          <Badge tone="neutral" size="sm">
                            {entry.relatedUnit === "earlier" ? "On an earlier unit" : "On a later unit"}
                          </Badge>
                        ) : null}
                      </span>
                      {entry.notes === null ? null : (
                        <span className="text-xs leading-5 text-ink-3">{entry.notes}</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          </TabsPanel>
        </EquipmentTabs>
        </SavedManualsProvider>
      </EquipmentEditContent>
    </PageScroll>
    </EquipmentEditMode>
    </EquipmentCareProvider>
  );
}

function PlanSetupLink({ plan }: { plan: { id: string; title: string } }) {
  return (
    <Link href={{ pathname: `/plans/${plan.id}`, query: { view: "setup" } }} scroll={false}
      className="inline-flex min-h-11 max-w-full items-center py-1 text-sm font-medium text-accent-text underline underline-offset-2 [overflow-wrap:anywhere] md:min-h-8">
      Set starting point for {plan.title}
    </Link>
  );
}

function BookingSummary({ booking, id }: { booking: NonNullable<TaskEntry["booking"]>; id: string }) {
  const date = bookingDateText(booking.status, booking.scheduledLocalDate);
  return (
    <span id={id} className="block basis-full min-w-0 text-xs text-blocked [overflow-wrap:anywhere]">
      {BOOKING_STATUS_PREFIX[booking.status]} {booking.providerId
        ? <EquipmentProviderLink id={booking.providerId} name={booking.providerName} />
        : booking.providerName}
      {booking.providerArchived && " (archived provider)"}{date && ` · ${date}`}
      {booking.windowNote && `, ${booking.windowNote}`} · Work still open
    </span>
  );
}

function EquipmentProviderLink({ id, name }: { id: string; name: string }) {
  return (
    <Link href={`/providers/${id}`} scroll={false}
      className="inline-flex min-h-11 min-w-11 max-w-full items-center justify-center rounded px-1 align-middle text-sm font-medium text-accent-text underline underline-offset-2 [overflow-wrap:anywhere] md:min-h-7 md:text-xs">
      {name}
    </Link>
  );
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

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
      <dd className="select-text text-sm wrap-anywhere text-ink">{value}</dd>
      {children === undefined ? null : (
        <dd className="max-w-prose text-xs leading-5 text-ink-3">{children}</dd>
      )}
    </div>
  );
}

function toFormInitial(
  detail: NonNullable<ReturnType<typeof readAssetDetail>>,
): EquipmentFormInitial {
  const { asset } = detail;
  return {
    assetId: asset.id,
    followsDeviceName: detail.haLinks.some(link => link.followsDeviceName),
    name: asset.name,
    category: asset.category,
    manufacturer: asset.manufacturer ?? "",
    modelName: asset.modelName ?? "",
    serialNumber: asset.serialNumber ?? "",
    productCode: asset.productCode ?? "",
    locationId: asset.locationId ?? "",
    parentAssetId: asset.parentAssetId ?? "",
    isVirtual: asset.isVirtual,
    status: asset.status,
    installedOn: asset.installedOn ?? "",
    installedOnPrecision: asset.installedOnPrecision ?? "",
    purchasePrice:
      asset.purchasePriceCents === null ? "" : (asset.purchasePriceCents / 100).toFixed(2),
    currency: asset.currency ?? "EUR",
    warrantyUntil: asset.warrantyUntil ?? "",
    expectedLifeYears: asset.expectedLifeYears === null ? "" : String(asset.expectedLifeYears),
    notes: asset.notes ?? "",
    consumables: detail.consumables.map((line) => ({
      partId: line.partId,
      role: line.role,
      qty: String(line.qtyMilli / 1000),
    })),
    systemIds: detail.systems.map((system) => system.id),
  };
}
