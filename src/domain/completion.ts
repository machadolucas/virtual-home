/**
 * The completion transaction: the single place work is recorded as done and stock leaves the shelf.
 *
 * Design: `docs/design-notes/domain-scheduling-inventory.md` §5.
 *
 * Three properties this module exists to guarantee, all of them tested:
 *
 *  1. **Idempotency.** `completion.request_id` is a client-generated key. The same tap arriving
 *     twice (a retry, or HA re-emitting a notification action) short-circuits on the first probe:
 *     no second completion, no second deduction, no state change. This is the single most
 *     important line in the system (§5.1 step 1).
 *  2. **Atomicity.** Materials, stock rows, the replacement, the occurrence close and the successor
 *     all happen in one `BEGIN IMMEDIATE` transaction. A failure anywhere rolls back everything —
 *     there is no state where stock moved but the completion did not exist.
 *  3. **Stock is never invented.** If a line asks for more than the ledger has, the server does not
 *     guess: it throws `InsufficientStockError` listing the three honest options, and the user
 *     picks. Retrying reuses the same `request_id`, so a lost response cannot double-complete.
 *
 * The three entry points here (`completeOccurrence`, `voidCompletion`, `correctCompletion`) take a
 * `DbHandle` and open their own `writeTx`. Everything else in this slice takes a `tx`.
 */
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { writeTx, type Db, type DbHandle } from "@/db/client";
import { newId } from "@/db/ids";
import {
  asset,
  auditLog,
  completion,
  completionMaterial,
  conditionEpisode,
  maintenanceOccurrence,
  maintenancePlan,
  serviceBooking,
  serviceProvider,
  stockTransaction,
  type CompletionOutcome,
  type CompletionPrecision,
  type CompletionSource,
  type MaterialResolution,
  type ReplacementReason,
  type StockResolution,
} from "@/db/schema";
import { matchesBookedVisit, type BookedVisit } from "@/domain/booking";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { compareLocalDate, localDateOf, type Clock, type LocalDate } from "@/domain/time";
import {
  anchorForCompletion,
  loadOccurrence,
  loadPlan,
  markCompleted,
  openOccurrenceOfPlan,
  reopenAfterVoid,
  reopenReview,
  successorBlockers,
  writeOccurrenceEvent,
} from "@/domain/occurrence";
import { computeNextDue, parseRecurrenceRule } from "@/domain/recurrence";
import { rearmRecipientStates } from "@/domain/notify/recipients";
import {
  completionStock,
  defaultCompletionMaterials,
  getPart,
  raiseNegativeStockAlert,
  recordTransaction,
  refreshLotEstimate,
  shelfBalancesOn,
  writeAudit,
  type DomainContext,
  type PartRow,
} from "@/domain/inventory";
import { replaceAsset, type ExistingAssetRef, type NewAssetInput } from "@/domain/assets";

export type CompletionRow = typeof completion.$inferSelect;
export type CompletionMaterialRow = typeof completionMaterial.$inferSelect;
export type StockTransactionRow = typeof stockTransaction.$inferSelect;
export type OccurrenceRow = typeof maintenanceOccurrence.$inferSelect;
/** Whatever `markCompleted` reports about the successor it generated. */
export type NextOccurrence = ReturnType<typeof markCompleted>["next"];

/** How the user wants a short line handled. Mandatory once a line is actually short. */
export type ShortResolution = "adjust_up" | "consume_available" | "note_discrepancy";

export const SHORT_RESOLUTION_OPTIONS = [
  "adjust_up",
  "consume_available",
  "note_discrepancy",
] as const satisfies readonly ShortResolution[];

export interface CompletionMaterialInput {
  partId: string;
  expectedUnit?: PartRow["unit"];
  expectedTrackingMode?: PartRow["trackingMode"];
  lotId?: string | null;
  storagePlaceId?: string | null;
  expectedQtyMilli?: number | null;
  /** What was really used. `0` records "we expected to use one, we did not". */
  actualQtyMilli: number;
  resolutionIfShort?: ShortResolution;
  notes?: string | null;
}

export interface CompletionReplacementInput {
  newAsset: NewAssetInput | ExistingAssetRef;
  review?: { assetId: string; updatedAtMs: number };
  reason: ReplacementReason;
  cloneConsumables?: boolean;
  cloneHaLinks?: boolean;
  notes?: string | null;
}

export interface CompletionInput {
  /** Client-generated UUIDv7, or `'act:' + nonce` for a notification action. REQUIRED. */
  requestId: string;
  occurrenceId: string;
  /** May be in the past; never more than 5 minutes in the future. */
  completedAtMs: number;
  completedAtPrecision?: CompletionPrecision;
  performedByUserId?: string | null;
  performedByProviderId?: string | null;
  /** Present only when the recorder chose the appointment shortcut. */
  bookedVisit?: BookedVisit;
  recordedByUserId?: string | null;
  notes?: string | null;
  effortMinutes?: number | null;
  outcome?: CompletionOutcome;
  /** Omitted ⇒ the occurrence's expected materials (§1.7 resolution order). */
  materials?: CompletionMaterialInput[];
  replacement?: CompletionReplacementInput;
  source?: CompletionSource;
}

export interface StockResolutionLine {
  partId: string;
  lotId: string | null;
  expectedQtyMilli: number | null;
  actualQtyMilli: number;
  availableMilli: number;
  shortfallMilli: number;
  resolution: MaterialResolution;
  consumptionTransactionId: string | null;
  adjustmentTransactionId: string | null;
}

export interface CompleteOccurrenceResult {
  completion: CompletionRow;
  /** `null` on an idempotent replay — a replay changes nothing, including the successor. */
  next: NextOccurrence | null;
  stockResolution: StockResolution;
  materials: CompletionMaterialRow[];
  lines: StockResolutionLine[];
  /** True when the request id had already been recorded and this call did nothing. */
  idempotentReplay: boolean;
  replacement: { oldAssetId: string; newAssetId: string; replacementId: string } | null;
}

/* -------------------------------------------------------------------------------------------------
 * Insufficient stock
 * ---------------------------------------------------------------------------------------------- */

export interface InsufficientStockLine {
  partId: string;
  partName: string;
  lotId: string | null;
  lotLabel?: string | null;
  availableMilli: number;
  requestedMilli: number;
  options: readonly ShortResolution[];
}

/**
 * The structured 409 of §5.3. The completion form keeps every field the user typed and adds a
 * per-line radio group; retrying reuses the same `requestId`, so a first attempt that actually
 * committed replays idempotently instead of double-completing.
 */
export class InsufficientStockError extends Error {
  readonly code = "insufficient_stock";
  readonly lines: InsufficientStockLine[];

  constructor(lines: InsufficientStockLine[]) {
    super(
      `insufficient stock for ${lines.length} line(s): ` +
        lines.map((l) => `${l.partName} needs ${l.requestedMilli}, has ${l.availableMilli}`).join("; "),
    );
    this.name = "InsufficientStockError";
    this.lines = lines;
  }
}

export function isInsufficientStockError(err: unknown): err is InsufficientStockError {
  return err instanceof InsufficientStockError;
}

/* -------------------------------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------------------------------- */

/** `'discrepancy_noted' > 'consumed_available' > 'adjusted_up' > 'sufficient' > 'none'` (§5.1.6). */
const RESOLUTION_RANK: Record<StockResolution, number> = {
  none: 0,
  sufficient: 1,
  adjusted_up: 2,
  consumed_available: 3,
  discrepancy_noted: 4,
};

function worstResolution(lines: readonly MaterialResolution[]): StockResolution {
  let worst: StockResolution = "none";
  for (const line of lines) {
    if (RESOLUTION_RANK[line] > RESOLUTION_RANK[worst]) worst = line;
  }
  return worst;
}

/** Five minutes of clock skew is tolerated; anything beyond is a future completion (§5.1.3). */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

const OPEN_STATUSES = new Set(["pending", "due"]);

function loadCompletionMaterials(tx: Db, completionId: string): CompletionMaterialRow[] {
  return tx
    .select()
    .from(completionMaterial)
    .where(eq(completionMaterial.completionId, completionId))
    .orderBy(asc(completionMaterial.id))
    .all();
}

export interface CompleteOccurrenceHooks {
  /** Optional task progress supplied with the completion, in the same transaction, once per request. */
  saveProgress?: (tx: Db) => void;
  /** Test seam for §9 item 44: inject a failure after the material rows are written. */
  afterMaterials?: () => void;
}

/* -------------------------------------------------------------------------------------------------
 * completeOccurrence
 * ---------------------------------------------------------------------------------------------- */

/**
 * Record that work happened. One `BEGIN IMMEDIATE` transaction, the steps of §5.1 in order.
 *
 * Concurrency (§5.2): two people pressing Done carry *different* request ids, so SQLite serialises
 * them, the winner commits and the loser's re-read sees `status = 'completed'` and throws
 * `ConflictError('already_closed')` — exactly one completion, exactly one deduction.
 */
export function completeOccurrence(
  handle: DbHandle,
  ctx: DomainContext,
  input: CompletionInput,
  hooks: CompleteOccurrenceHooks = {},
): CompleteOccurrenceResult {
  return writeTx(handle.db, (tx) => completeOccurrenceInTx(tx, ctx, input, hooks));
}

/** The body of `completeOccurrence`, for callers that already hold the write transaction. */
export function completeOccurrenceInTx(
  tx: Db,
  ctx: DomainContext,
  input: CompletionInput,
  hooks: CompleteOccurrenceHooks = {},
): CompleteOccurrenceResult {
  const now = ctx.clock.now();

  // 1. Idempotency probe. No stock movement, no state change, no audit row.
  const existing = tx
    .select()
    .from(completion)
    .where(eq(completion.requestId, input.requestId))
    .get();
  if (existing) {
    return {
      completion: existing,
      next: null,
      stockResolution: existing.stockResolution,
      materials: loadCompletionMaterials(tx, existing.id),
      lines: [],
      idempotentReplay: true,
      replacement: null,
    };
  }

  // 2. Load and guard. We already hold the write lock, so this read is the serialisation point.
  const occurrence = tx
    .select()
    .from(maintenanceOccurrence)
    .where(eq(maintenanceOccurrence.id, input.occurrenceId))
    .get();
  if (!occurrence) throw new NotFoundError("maintenance_occurrence", input.occurrenceId);
  if (!OPEN_STATUSES.has(occurrence.status)) {
    throw new ConflictError("already_closed", `occurrence is ${occurrence.status}`, {
      occurrenceId: occurrence.id,
      status: occurrence.status,
      completionId: occurrence.completionId,
      closedAtMs: occurrence.closedAtMs,
    });
  }

  // A replay must succeed even though the original swap has changed the old unit.
  // On a first save, check the exact unit reviewed before any work or stock writes.
  const review = input.replacement?.review;
  if (review) {
    const source = tx.select({ updatedAtMs: asset.updatedAtMs }).from(asset)
      .where(eq(asset.id, review.assetId)).get();
    if (occurrence.assetId !== review.assetId || source?.updatedAtMs !== review.updatedAtMs) {
      throw new ConflictError("completion_replacement_changed", "Check the original equipment before recording its replacement.");
    }
  }

  // 3. Derive dates. Backdating is legitimate; a future completion is not.
  if (input.completedAtMs > now + FUTURE_TOLERANCE_MS) {
    throw new ValidationError("completed_in_future", "a completion cannot be in the future", {
      completedAtMs: input.completedAtMs,
      nowMs: now,
    });
  }
  const completedLocalDate = localDateOf(input.completedAtMs, ctx.tz);
  const today = localDateOf(now, ctx.tz);

  // A completion always names who did the work: a household user, or a professional. When neither
  // is given we fall back to the actor, because "someone typed Done" is who did it.
  const performedByProviderId = input.performedByProviderId ?? null;
  const performedByUserId =
    input.performedByUserId ?? (performedByProviderId === null ? ctx.actorUserId : null);
  if (input.bookedVisit) {
    const visit = tx.select().from(serviceBooking).where(eq(serviceBooking.id, input.bookedVisit.id)).get();
    if (!visit || visit.occurrenceId !== occurrence.id || occurrence.serviceBookingId !== visit.id ||
      !matchesBookedVisit(input.bookedVisit, visit) || performedByProviderId !== visit.providerId ||
      performedByUserId !== null) {
      throw new ConflictError("completion_visit_changed", "Check who did the work before recording it.");
    }
  }
  if (performedByProviderId !== null) {
    const provider = tx.select({ archivedAtMs: serviceProvider.archivedAtMs }).from(serviceProvider)
      .where(eq(serviceProvider.id, performedByProviderId)).get();
    if (provider?.archivedAtMs !== null) {
      throw new ConflictError("provider_archived", "Choose an active provider.");
    }
  }
  if (performedByUserId === null && performedByProviderId === null) {
    throw new ValidationError(
      "no_performer",
      "a completion needs a performer: a household user or a service provider",
      { occurrenceId: occurrence.id },
    );
  }

  // 4. Keep omitted material defaults identical across the phone and approval flows.
  const materialInputs: CompletionMaterialInput[] =
    input.materials ?? defaultCompletionMaterials(tx, occurrence);

  // 5a. Resolve each line's lot and availability *before* writing anything, so an unresolved
  // shortfall throws with every short line enumerated and the transaction rolls back whole.
  interface PreparedLine {
    input: CompletionMaterialInput;
    part: PartRow;
    lotId: string | null;
    lotNote: string | null;
    availableMilli: number;
  }

  const consumedSoFar = new Map<string, Map<string | null, number>>();
  const prepared: PreparedLine[] = [];
  const short: InsufficientStockLine[] = [];

  for (const line of materialInputs) {
    if (!Number.isInteger(line.actualQtyMilli) || line.actualQtyMilli < 0) {
      throw new ValidationError("actual_qty_invalid", "actualQtyMilli must be a non-negative integer", {
        partId: line.partId,
        actualQtyMilli: line.actualQtyMilli,
      });
    }
    const partRow = getPart(tx, line.partId);
    if ((line.actualQtyMilli > 0 && partRow.archivedAtMs !== null) ||
      (line.expectedUnit !== undefined && line.expectedUnit !== partRow.unit) ||
      (line.expectedTrackingMode !== undefined && line.expectedTrackingMode !== partRow.trackingMode)) {
      throw new ConflictError("completion_supply_changed", "Check this supply before recording the work.", {
        partId: partRow.id, name: partRow.name,
      });
    }
    if (partRow.trackingMode === "discrete" && line.actualQtyMilli % 1000 !== 0) {
      throw new ValidationError(
        "qty_not_whole_unit",
        "a discrete part is used in whole units (multiples of 1000)",
        { partId: partRow.id, actualQtyMilli: line.actualQtyMilli },
      );
    }

    const reserved = consumedSoFar.get(partRow.id) ?? new Map<string | null, number>();
    const { lotId, lotLabel, availableMilli: available } = completionStock(
      tx, partRow, line.actualQtyMilli, completedLocalDate, today, { lotId: line.lotId, reserved },
    );
    if (reserved.has(lotId)) {
      throw new ValidationError("duplicate_material", "Combine amounts for the same supply and lot.", {
        partId: partRow.id, lotId,
      });
    }
    // Reserve only what this line will remove. A stock correction covers its own shortfall.
    let deduction = line.actualQtyMilli;
    if (deduction > 0 && deduction > available) {
      if (line.resolutionIfShort === "adjust_up") deduction = available;
      if (line.resolutionIfShort === "consume_available") deduction = Math.max(0, available);
    }
    reserved.set(lotId, deduction);
    consumedSoFar.set(partRow.id, reserved);
    prepared.push({
      input: line,
      part: partRow,
      lotId,
      lotNote: line.lotId == null && lotLabel !== null ? `lot chosen automatically (FEFO): ${lotLabel}` : null,
      availableMilli: available,
    });

    if (line.actualQtyMilli > 0 && line.actualQtyMilli > available && line.resolutionIfShort === undefined) {
      short.push({
        partId: partRow.id,
        partName: partRow.name,
        lotId,
        ...(lotLabel === null ? {} : { lotLabel }),
        availableMilli: available,
        requestedMilli: line.actualQtyMilli,
        options: SHORT_RESOLUTION_OPTIONS,
      });
    }
  }

  if (short.length > 0) {
    // Throwing rolls the whole transaction back: no completion, no stock rows, nothing partial.
    throw new InsufficientStockError(short);
  }

  hooks.saveProgress?.(tx);

  // 4 (cont.) Insert the completion. `asset_id` snapshots the unit that was *serviced* — the old
  // one on a replacement, which is what makes per-unit history honest (§5.5 step 4).
  const completionId = newId();
  tx.insert(completion)
    .values({
      id: completionId,
      requestId: input.requestId,
      occurrenceId: occurrence.id,
      planId: occurrence.planId,
      assetId: occurrence.assetId,
      procedureVersionId: occurrence.procedureVersionId,
      completedAtMs: input.completedAtMs,
      completedLocalDate,
      completedAtPrecision: input.completedAtPrecision ?? "exact",
      performedByUserId,
      performedByProviderId,
      recordedBy: input.recordedByUserId ?? ctx.actorUserId,
      notes: input.notes ?? null,
      effortMinutes: input.effortMinutes ?? null,
      outcome: input.outcome ?? "done",
      stockResolution: "none",
      isReplacement: input.replacement !== undefined,
      source: input.source ?? "web",
      createdAtMs: now,
      createdBy: ctx.actorUserId,
      updatedAtMs: now,
      updatedBy: ctx.actorUserId,
    })
    .run();

  // 5. Per material line, in input order — deterministic, so tests are stable.
  const groupId = newId();
  const lines: StockResolutionLine[] = [];

  for (const line of prepared) {
    const actual = line.input.actualQtyMilli;
    const available = line.availableMilli;
    let resolution: MaterialResolution = "sufficient";
    let shortfall = 0;
    let consumptionId: string | null = null;
    let adjustmentId: string | null = null;
    const notes: string[] = [];
    if (line.input.notes) notes.push(line.input.notes);
    if (line.lotNote) notes.push(line.lotNote);

    const consume = (qtyMilli: number): string => {
      const row = recordTransaction(tx, ctx, {
        partId: line.input.partId,
        lotId: line.lotId,
        storagePlaceId: line.input.storagePlaceId ?? null,
        qtyMilli: -qtyMilli,
        kind: "consumption",
        reason: "maintenance_consumption",
        occurrenceId: occurrence.id,
        completionId,
        transactionGroupId: groupId,
        occurredAtMs: input.completedAtMs,
      });
      return row.id;
    };

    if (actual === 0) {
      // A useful record with no movement: "we expected to use a filter, we did not."
      resolution = "sufficient";
    } else if (actual <= available) {
      consumptionId = consume(actual);
      resolution = "sufficient";
    } else {
      // The reconciliation branch: the completion is never lost and stock is never invented.
      const choice = line.input.resolutionIfShort;
      /* c8 ignore next 3 -- guarded by the pre-pass above */
      if (choice === undefined) {
        throw new ValidationError("resolution_required", "resolutionIfShort is mandatory here");
      }
      if (choice === "adjust_up") {
        // "There was more on the shelf than recorded." Net stock effect: zero.
        const missing = actual - available;
        adjustmentId = recordTransaction(tx, ctx, {
          partId: line.input.partId,
          lotId: line.lotId,
          storagePlaceId: line.input.storagePlaceId ?? null,
          qtyMilli: missing,
          kind: "adjustment",
          reason: "reconcile_missing_stock",
          occurrenceId: occurrence.id,
          completionId,
          transactionGroupId: groupId,
          occurredAtMs: input.completedAtMs,
          notes: `stock adjusted up by ${missing} milli: more on the shelf than recorded`,
        }).id;
        consumptionId = consume(actual);
        resolution = "adjusted_up";
        writeAudit(tx, ctx, {
          entityTable: "stock_transaction",
          entityId: adjustmentId,
          action: "stock_adjusted",
          summary: `${line.part.name}: adjusted up ${missing} milli while completing "${occurrence.title}"`,
          requestId: input.requestId,
        });
      } else if (choice === "consume_available") {
        // "We only had this much recorded; the rest came from somewhere unrecorded."
        const usable = Math.max(available, 0);
        if (usable > 0) consumptionId = consume(usable);
        shortfall = actual - usable;
        resolution = "consumed_available";
        writeAudit(tx, ctx, {
          entityTable: "completion",
          entityId: completionId,
          action: "stock_shortfall",
          summary: `${line.part.name}: used ${actual} milli, only ${usable} milli was recorded`,
          requestId: input.requestId,
        });
      } else {
        // "Record the truth now, fix the books later." The balance is allowed to go negative.
        consumptionId = consume(actual);
        resolution = "discrepancy_noted";
        // A later receipt can already have covered a historical discrepancy. Ask for a count
        // only if the physical shelf or the chosen lot is still negative today.
        const balances = shelfBalancesOn(tx, line.input.partId, today);
        const lotBalance = line.lotId ? balances.lots.get(line.lotId) ?? 0 : 0;
        const balance = lotBalance < 0 ? lotBalance : balances.totalMilli;
        raiseNegativeStockAlert(tx, ctx, line.part, balance, lotBalance < 0 ? line.lotId : null,
          `Completing “${occurrence.title}”`);
        writeAudit(tx, ctx, {
          entityTable: "completion",
          entityId: completionId,
          action: "stock_discrepancy",
          summary: `${line.part.name}: used ${actual} milli on ${completedLocalDate} with ${available} milli available`,
          requestId: input.requestId,
        });
      }
    }

    tx.insert(completionMaterial)
      .values({
        id: newId(),
        completionId,
        partId: line.input.partId,
        lotId: line.lotId,
        expectedQtyMilli: line.input.expectedQtyMilli ?? null,
        actualQtyMilli: actual,
        shortfallMilli: shortfall,
        resolution,
        stockTransactionId: consumptionId,
        notes: notes.length > 0 ? notes.join(" · ") : null,
      })
      .run();

    if (consumptionId !== null && line.part.trackingMode === "estimated" && line.lotId !== null) {
      refreshLotEstimate(tx, ctx, line.lotId, now);
    }

    lines.push({
      partId: line.input.partId,
      lotId: line.lotId,
      expectedQtyMilli: line.input.expectedQtyMilli ?? null,
      actualQtyMilli: actual,
      availableMilli: available,
      shortfallMilli: shortfall,
      resolution,
      consumptionTransactionId: consumptionId,
      adjustmentTransactionId: adjustmentId,
    });
  }

  hooks.afterMaterials?.();

  // 6. The completion's own resolution is the worst of its lines.
  const stockResolution = worstResolution(lines.map((line) => line.resolution));

  // 9. Replacement, before the successor is generated: repointing the plans first means the
  // successor snapshots the *new* unit, which is what "forward-looking" means.
  let replacementResult: CompleteOccurrenceResult["replacement"] = null;
  if (input.replacement) {
    if (occurrence.assetId === null) {
      throw new ValidationError(
        "replacement_without_asset",
        "only an occurrence against an asset can record a replacement",
        { occurrenceId: occurrence.id },
      );
    }
    const swap = replaceAsset(tx, ctx, {
      oldAssetId: occurrence.assetId,
      newAsset: input.replacement.newAsset,
      replacedOn: completedLocalDate,
      reason: input.replacement.reason,
      occurrenceId: occurrence.id,
      completionId,
      cloneConsumables: input.replacement.cloneConsumables ?? false,
      cloneHaLinks: input.replacement.cloneHaLinks ?? false,
      notes: input.replacement.notes ?? null,
    });
    replacementResult = {
      oldAssetId: swap.oldAsset.id,
      newAssetId: swap.newAsset.id,
      replacementId: swap.replacement.id,
    };
  }

  const withResolution = tx
    .update(completion)
    .set({ stockResolution, updatedAtMs: now, updatedBy: ctx.actorUserId })
    .where(eq(completion.id, completionId))
    .returning()
    .get();

  // §6.6: a battery task that was actually done closes its condition episode as `completed` —
  // which is the *only* close reason that means maintenance happened.
  if (occurrence.conditionEpisodeId !== null) {
    tx.update(conditionEpisode)
      .set({ closedAtMs: now, closeReason: "completed" })
      .where(
        and(
          eq(conditionEpisode.id, occurrence.conditionEpisodeId),
          isNull(conditionEpisode.closedAtMs),
        ),
      )
      .run();
  }

  // 7, 8, 10. Close the occurrence, clear the notifications, generate the successor, move the
  // plan anchor — all of that is `occurrence.ts`'s job and all of it is still this transaction.
  const { next } = markCompleted(tx, ctx, {
    occurrenceId: occurrence.id,
    completionId,
    completedLocalDate,
    completedAtMs: input.completedAtMs,
  });

  // 11. Audit.
  writeAudit(tx, ctx, {
    entityTable: "completion",
    entityId: completionId,
    action: "completed",
    summary: `"${occurrence.title}" completed on ${completedLocalDate} (stock: ${stockResolution})`,
    requestId: input.requestId,
  });

  return {
    completion: withResolution,
    next,
    stockResolution,
    materials: loadCompletionMaterials(tx, completionId),
    lines,
    idempotentReplay: false,
    replacement: replacementResult,
  };
}

/* -------------------------------------------------------------------------------------------------
 * voidCompletion
 * ---------------------------------------------------------------------------------------------- */

export interface VoidCompletionInput {
  completionId: string;
  occurrenceId?: string;
  expectedSuccessorId?: string | null;
  reason: string;
  /** Idempotency key for the void itself, recorded on the `audit_log` row. */
  requestId: string;
}

export interface VoidCompletionResult {
  completion: CompletionRow;
  cancelledOccurrenceId?: string;
  /** The mirror rows written to restore the balance. */
  reversals: StockTransactionRow[];
  idempotentReplay: boolean;
}

/**
 * Undo a completion (§5.4). Nothing is deleted: the completion row and its material lines stay so
 * history reads "completed 12 Jun, voided 14 Jun by Lucas (wrong task)", and every stock row is
 * reversed by a mirror row whose `reverses_transaction_id` makes a second reversal impossible.
 */
export function voidCompletion(
  handle: DbHandle,
  ctx: DomainContext,
  input: VoidCompletionInput,
): VoidCompletionResult {
  return writeTx(handle.db, (tx) => {
    const now = ctx.clock.now();

    // 1. Idempotency probe on the void's own request id.
    const replay = tx
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.requestId, input.requestId), eq(auditLog.action, "completion_voided")))
      .get();
    if (replay) {
      if (replay.entityId !== input.completionId || replay.entityTable !== "completion" ||
          replay.actorUserId !== ctx.actorUserId || replay.actorKind !== ctx.actorKind) {
        throw new ConflictError("void_request_mismatch");
      }
      const row = tx.select().from(completion).where(eq(completion.id, replay.entityId)).get();
      if (!row) throw new NotFoundError("completion", replay.entityId);
      if (row.voidReason !== input.reason || (input.occurrenceId !== undefined && row.occurrenceId !== input.occurrenceId)) {
        throw new ConflictError("void_request_mismatch");
      }
      return { completion: row, reversals: [], idempotentReplay: true };
    }

    // 2. Assert not already voided.
    const row = tx.select().from(completion).where(eq(completion.id, input.completionId)).get();
    if (!row) throw new NotFoundError("completion", input.completionId);
    if (row.voidedAtMs !== null) {
      throw new ConflictError("already_voided", "that completion has already been voided", {
        completionId: row.id,
        voidedAtMs: row.voidedAtMs,
      });
    }

    // Match the exact task from the receipt, even for an old browser tab. The lineage
    // and progress checks in reopenAfterVoid run under this same write lock.
    const task = loadOccurrence(tx, row.occurrenceId);
    if ((input.occurrenceId !== undefined && input.occurrenceId !== row.occurrenceId) ||
        task.completionId !== row.id || task.status !== "completed" || task.planId !== row.planId) {
      throw new ConflictError("completion_task_mismatch");
    }
    const { blocked, successor } = reopenReview(tx, ctx, task.id);
    if (blocked) {
      throw new ConflictError(blocked, undefined, {
        occurrenceId: successor?.id ?? task.id,
        ...(blocked === "successor_touched" && successor ? { blockers: successorBlockers(tx, successor) } : {}),
      });
    }
    if (input.expectedSuccessorId !== undefined && (successor?.id ?? null) !== input.expectedSuccessorId) {
      throw new ConflictError("schedule_changed");
    }

    // 4. Mirror every stock row of the completion. `reverses_transaction_id IS NULL` skips the
    // mirrors themselves, so a re-run cannot chase its own tail.
    const originals = tx
      .select()
      .from(stockTransaction)
      .where(
        and(
          eq(stockTransaction.completionId, row.id),
          isNull(stockTransaction.reversesTransactionId),
        ),
      )
      .orderBy(asc(stockTransaction.id))
      .all();

    const reversalGroupId = newId();
    const reversals = originals.map((original) =>
      recordTransaction(tx, ctx, {
        partId: original.partId,
        lotId: original.lotId,
        storagePlaceId: original.storagePlaceId,
        leaveStorageUnset: original.storagePlaceId === null ? true : undefined,
        qtyMilli: -original.qtyMilli,
        kind: "correction",
        reason: "completion_voided",
        occurrenceId: original.occurrenceId,
        completionId: original.completionId,
        transactionGroupId: reversalGroupId,
        reversesTransactionId: original.id,
        occurredAtMs: now,
        notes: `completion voided: ${input.reason}`,
      }),
    );
    // A single lot may have both a consumption and one or more correction rows.
    for (const lotId of new Set(reversals.map(movement => movement.lotId))) {
      if (lotId !== null) refreshLotEstimate(tx, ctx, lotId, now);
    }

    // 5. Mark the completion voided *before* reopening, so the occurrence's live-completion index
    // is free and `reopenAfterVoid` sees the correct "most recent non-voided completion".
    const voided = tx
      .update(completion)
      .set({
        voidedAtMs: now,
        voidedBy: ctx.actorUserId,
        voidReason: input.reason,
        updatedAtMs: now,
        updatedBy: ctx.actorUserId,
      })
      .where(eq(completion.id, row.id))
      .returning()
      .get();

    // 3, 6, 7. Successor check, reopen, notification rebuild and the plan-anchor revert.
    reopenAfterVoid(tx, ctx, row.occurrenceId);

    // 8. Audit — and the idempotency record the probe above reads.
    writeAudit(tx, ctx, {
      entityTable: "completion",
      entityId: row.id,
      action: "completion_voided",
      summary: `completion voided: ${input.reason}`,
      requestId: input.requestId,
    });

    return { completion: voided, reversals, idempotentReplay: false, cancelledOccurrenceId: successor?.id };
  });
}

/* -------------------------------------------------------------------------------------------------
 * correctCompletion
 * ---------------------------------------------------------------------------------------------- */

export interface CorrectionMaterialInput {
  partId: string;
  lotId?: string | null;
  /** The corrected quantity. The delta against the recorded one becomes a `correction` row. */
  actualQtyMilli: number;
}

export interface CorrectCompletionInput {
  completionId: string;
  occurrenceId?: string;
  notes?: string | null;
  effortMinutes?: number | null;
  outcome?: CompletionOutcome;
  performedByUserId?: string | null;
  performedByProviderId?: string | null;
  /**
   * "It was actually done on Tuesday." Re-derives `completed_local_date` and, when this completion
   * seeded the plan's still-untouched successor, regenerates that successor's due date (§5.4).
   */
  completedAtMs?: number;
  materials?: CorrectionMaterialInput[];
  requestId?: string | null;
}

/** What a corrected completion date did to the successor it had seeded. */
export interface RegeneratedSuccessor {
  occurrenceId: string;
  fromDueDate: LocalDate;
  toDueDate: LocalDate;
}

export interface CorrectCompletionResult {
  completion: CompletionRow;
  materials: CompletionMaterialRow[];
  /** One `correction` row per changed stock deduction. */
  corrections: StockTransactionRow[];
  /** `null` unless a corrected date actually moved the successor. */
  regeneratedSuccessor: RegeneratedSuccessor | null;
}

/**
 * Fix a typo without voiding (§5.4). Allowed fields are notes, effort, outcome, the performer, the
 * completion date and material quantities. A quantity change writes a `correction` row for the
 * **delta**; the original consumption row is never touched.
 *
 * Sign note: §5.4 spells the delta `newActual - oldActual`, which is the change in *consumption*.
 * The ledger records the change in *stock*, so the row carries `oldActual - newActual` — using more
 * takes the balance down. With `consume_available`, only the amount originally drawn from the
 * shelf is eligible for a refund. Corrections to the unrecorded amount change only the shortfall.
 *
 * A corrected **date** re-anchors the schedule: the plan's anchor follows it, and the successor
 * this completion seeded is regenerated — but only while that successor is untouched. If someone
 * has already worked on it, this throws `ConflictError('successor_touched')` exactly as a void
 * does, because silently moving a task someone is standing in front of is worse than refusing.
 */
export function correctCompletion(
  handle: DbHandle,
  ctx: DomainContext,
  input: CorrectCompletionInput,
): CorrectCompletionResult {
  return writeTx(handle.db, (tx) => {
    const now = ctx.clock.now();
    const row = tx.select().from(completion).where(eq(completion.id, input.completionId)).get();
    if (!row) throw new NotFoundError("completion", input.completionId);
    if (row.voidedAtMs !== null) {
      throw new ConflictError("already_voided", "a voided completion cannot be corrected", {
        completionId: row.id,
      });
    }
    if (input.occurrenceId !== undefined && input.occurrenceId !== row.occurrenceId) {
      throw new ConflictError("completion_task_mismatch");
    }

    const changes: Record<string, [unknown, unknown]> = {};
    const patch: Partial<typeof completion.$inferInsert> = {
      updatedAtMs: now,
      updatedBy: ctx.actorUserId,
    };
    if (input.notes !== undefined && input.notes !== row.notes) {
      patch.notes = input.notes;
      changes.notes = [row.notes, input.notes];
    }
    if (input.effortMinutes !== undefined && input.effortMinutes !== row.effortMinutes) {
      patch.effortMinutes = input.effortMinutes;
      changes.effort_minutes = [row.effortMinutes, input.effortMinutes];
    }
    if (input.outcome !== undefined && input.outcome !== row.outcome) {
      patch.outcome = input.outcome;
      changes.outcome = [row.outcome, input.outcome];
    }
    if (
      input.performedByUserId !== undefined &&
      input.performedByUserId !== row.performedByUserId
    ) {
      patch.performedByUserId = input.performedByUserId;
      changes.performed_by_user_id = [row.performedByUserId, input.performedByUserId];
    }
    if (
      input.performedByProviderId !== undefined &&
      input.performedByProviderId !== row.performedByProviderId
    ) {
      patch.performedByProviderId = input.performedByProviderId;
      changes.performed_by_provider_id = [row.performedByProviderId, input.performedByProviderId];
    }

    let regeneratedSuccessor: RegeneratedSuccessor | null = null;
    if (input.completedAtMs !== undefined && input.completedAtMs !== row.completedAtMs) {
      if (input.completedAtMs > now + FUTURE_TOLERANCE_MS) {
        throw new ValidationError("completed_in_future", "a completion cannot be in the future", {
          completedAtMs: input.completedAtMs,
          nowMs: now,
        });
      }
      const completedLocalDate = localDateOf(input.completedAtMs, ctx.tz);
      patch.completedAtMs = input.completedAtMs;
      patch.completedLocalDate = completedLocalDate;
      changes.completed_at_ms = [row.completedAtMs, input.completedAtMs];
      if (completedLocalDate !== row.completedLocalDate) {
        changes.completed_local_date = [row.completedLocalDate, completedLocalDate];
      }
      regeneratedSuccessor = recomputeSchedule(tx, ctx, row, completedLocalDate, input.requestId);
    }

    const corrections: StockTransactionRow[] = [];
    const groupId = newId();
    const seenMaterials = new Set<string>();
    let materialsChanged = false;

    for (const line of input.materials ?? []) {
      if (!Number.isInteger(line.actualQtyMilli) || line.actualQtyMilli < 0) {
        throw new ValidationError(
          "actual_qty_invalid",
          "actualQtyMilli must be a non-negative integer",
          { partId: line.partId, actualQtyMilli: line.actualQtyMilli },
        );
      }
      const lotId = line.lotId ?? null;
      const matches = tx
        .select()
        .from(completionMaterial)
        .where(
          and(
            eq(completionMaterial.completionId, row.id),
            eq(completionMaterial.partId, line.partId),
            lotId === null
              ? isNull(completionMaterial.lotId)
              : eq(completionMaterial.lotId, lotId),
          ),
        )
        .limit(2).all();
      const existing = matches[0];
      if (!existing) {
        throw new NotFoundError("completion_material", `${row.id}/${line.partId}`);
      }
      if (matches.length > 1 || seenMaterials.has(existing.id)) {
        throw new ValidationError("duplicate_material", "Each supply and lot must identify one correction.");
      }
      seenMaterials.add(existing.id);
      if (line.actualQtyMilli === existing.actualQtyMilli) continue;
      materialsChanged = true;

      let shortfallMilli = 0;
      if (existing.resolution === "consumed_available") {
        if (line.actualQtyMilli % 1000 !== 0 && getPart(tx, line.partId).trackingMode === "discrete") {
          throw new ValidationError("qty_not_whole_unit", "A discrete supply is used in whole units.");
        }
        const consumption = existing.stockTransactionId === null ? null : tx
          .select({ qtyMilli: stockTransaction.qtyMilli }).from(stockTransaction)
          .where(eq(stockTransaction.id, existing.stockTransactionId)).get();
        // The original debit is immutable, even after repeated edits to this amount.
        const originallyUsed = -(consumption?.qtyMilli ?? 0);
        shortfallMilli = Math.max(0, line.actualQtyMilli - originallyUsed);
      }
      const previousDebit = existing.actualQtyMilli - existing.shortfallMilli;
      const delta = line.actualQtyMilli - shortfallMilli - previousDebit;
      if (delta !== 0) {
        corrections.push(recordTransaction(tx, ctx, {
          partId: line.partId,
          lotId,
          qtyMilli: -delta,
          kind: "correction",
          reason: "manual_correction",
          occurrenceId: row.occurrenceId,
          completionId: row.id,
          transactionGroupId: groupId,
          occurredAtMs: now,
          notes:
            `quantity corrected from ${existing.actualQtyMilli} to ${line.actualQtyMilli} milli ` +
            `(delta ${delta})`,
        }));
        if (lotId !== null) refreshLotEstimate(tx, ctx, lotId, now);
      }

      tx.update(completionMaterial)
        .set({ actualQtyMilli: line.actualQtyMilli, shortfallMilli })
        .where(eq(completionMaterial.id, existing.id))
        .run();

      writeAudit(tx, ctx, {
        entityTable: "completion_material",
        entityId: existing.id,
        action: "updated",
        summary: `quantity corrected on completion ${row.id}`,
        changes: {
          actual_qty_milli: [existing.actualQtyMilli, line.actualQtyMilli],
          ...(existing.shortfallMilli !== shortfallMilli
            ? { shortfall_milli: [existing.shortfallMilli, shortfallMilli] as [number, number] } : {}),
        },
        requestId: input.requestId ?? null,
      });
    }

    const updated = !materialsChanged && Object.keys(changes).length === 0 ? row : tx
      .update(completion)
      .set(patch)
      .where(eq(completion.id, row.id))
      .returning()
      .get();

    if (Object.keys(changes).length > 0) {
      writeAudit(tx, ctx, {
        entityTable: "completion",
        entityId: row.id,
        action: "updated",
        summary: "completion corrected",
        changes,
        requestId: input.requestId ?? null,
      });
    }

    return {
      completion: updated,
      materials: loadCompletionMaterials(tx, row.id),
      corrections,
      regeneratedSuccessor,
    };
  });
}

/**
 * The scheduling half of a date correction: move the plan's anchor to the corrected date and, if
 * this completion seeded the plan's current open occurrence, recompute that occurrence's due date
 * from the corrected anchor.
 *
 * Calendar-anchored rules measure from the *due date* of the occurrence that was closed, so their
 * successor does not move at all — which is the §2 rule ("a completion date does not move a
 * calendar series") falling out for free rather than being special-cased.
 */
function recomputeSchedule(
  tx: Db,
  ctx: DomainContext,
  row: CompletionRow,
  completedLocalDate: LocalDate,
  requestId: string | null | undefined,
): RegeneratedSuccessor | null {
  if (row.planId === null) return null;
  const now = ctx.clock.now();
  const plan = loadPlan(tx, row.planId);
  // A later skip or explicit schedule reset can retain the same last completion.
  // Its anchor is independent of changes to the earlier receipt.
  if (plan.lastCompletionId !== row.id || plan.scheduleAnchorSource !== "completion") return null;
  const rule = parseRecurrenceRule(plan.recurrenceJson);
  const closed = loadOccurrence(tx, row.occurrenceId);
  const anchor = anchorForCompletion(rule, closed, completedLocalDate);

  // The anchor only follows a correction to the *latest* completion; correcting an older one
  // rewrites history, not the schedule.
  if (plan.scheduleAnchorDate !== anchor.date) {
    tx.update(maintenancePlan)
      .set({
        scheduleAnchorDate: anchor.date,
        scheduleAnchorSource: "completion",
        updatedAtMs: now,
        updatedBy: ctx.actorUserId,
      })
      .where(eq(maintenancePlan.id, plan.id))
      .run();
    writeAudit(tx, ctx, {
      entityTable: "maintenance_plan",
      entityId: plan.id,
      action: "updated",
      summary: `anchor moved to ${anchor.date ?? "none"} by a corrected completion date`,
      changes: { schedule_anchor_date: [plan.scheduleAnchorDate, anchor.date] },
      requestId: requestId ?? null,
    });
  }

  const successor = openOccurrenceOfPlan(tx, plan.id);
  if (!successor) return null;
  let note: { generatedByCompletionId?: string } = {};
  if (successor.generationNoteJson !== null) {
    try {
      note = JSON.parse(successor.generationNoteJson) as { generatedByCompletionId?: string };
    } catch {
      note = {};
    }
  }
  if (note?.generatedByCompletionId !== row.id) return null;

  const next = computeNextDue(rule, anchor, now, ctx.tz);
  if (next === null || next.dueDate === successor.dueDate) return null;

  const blockers = successorBlockers(tx, successor);
  if (blockers.length > 0) {
    throw new ConflictError(
      "successor_touched",
      `the successor occurrence has been worked on (${blockers.join(", ")}) — handle it first`,
      { occurrenceId: successor.id, blockers },
    );
  }

  const today = localDateOf(now, ctx.tz);
  const status = compareLocalDate(next.dueDate, today) > 0 ? "pending" : "due";
  const moved = tx
    .update(maintenanceOccurrence)
    .set({
      dueDate: next.dueDate,
      // A regenerated date *is* the original one: this occurrence was never postponed, its seed
      // was wrong. `original_due_date` is what postpone-distance is measured from, so it moves.
      originalDueDate: next.dueDate,
      windowStartDate: next.windowStartDate ?? null,
      windowEndDate: next.windowEndDate ?? null,
      status,
      becameDueAtMs: status === "due" ? (successor.becameDueAtMs ?? now) : successor.becameDueAtMs,
      generationNoteJson: JSON.stringify({
        ...note,
        missedSeriesDates: next.missedSeriesDates,
        anchorSource: anchor.source,
        anchorDate: anchor.date,
        note: "regenerated after the completion date was corrected",
      }),
      updatedAtMs: now,
      updatedBy: ctx.actorUserId,
    })
    .where(eq(maintenanceOccurrence.id, successor.id))
    .returning()
    .get();

  // The pending reminder is about the old date: cancel it and re-anchor the series.
  rearmRecipientStates(tx, ctx, moved, "postponed");

  writeOccurrenceEvent(tx, ctx, {
    occurrenceId: moved.id,
    kind: "postponed",
    fromStatus: successor.status,
    toStatus: status,
    fromDueDate: successor.dueDate,
    toDueDate: next.dueDate,
    reason: "completion_date_corrected",
    detail: { completionId: row.id, anchorDate: anchor.date },
  });
  writeAudit(tx, ctx, {
    entityTable: "maintenance_occurrence",
    entityId: moved.id,
    action: "updated",
    summary: `successor regenerated to ${next.dueDate} after the completion date was corrected`,
    changes: { due_date: [successor.dueDate, next.dueDate] },
    requestId: requestId ?? null,
  });

  return {
    occurrenceId: moved.id,
    fromDueDate: successor.dueDate,
    toDueDate: next.dueDate,
  };
}

/* -------------------------------------------------------------------------------------------------
 * The notification engine's entry point
 * ---------------------------------------------------------------------------------------------- */

export interface CompleteFromActionDeps {
  handle: DbHandle;
  clock: Clock;
  tz: string;
}

export interface CompleteFromActionInput {
  occurrenceId: string;
  /** The recipient whose phone the tap came from — the performer of record. */
  recipientUserId: string;
  /** `'act:' + nonce`, which is what makes a re-delivered HA action harmless. */
  requestId: string;
}

/**
 * The `Done` button. Uses the occurrence's expected materials with no shortfall resolution, so a
 * short shelf throws `InsufficientStockError` and the caller records `applied_effect = 'noop'` and
 * deep-links into the reconciliation flow (§4.7, and open question 5 in §10).
 */
export function completeFromAction(
  deps: CompleteFromActionDeps,
): (input: CompleteFromActionInput, gate?: { tx: Db; ctx: DomainContext }) => CompleteOccurrenceResult {
  return (input, gate) => {
    // The listener has already locked this task. Use its clock and household time zone
    // for the stock check and the receipt, even across a midnight or settings change.
    const ctx: DomainContext = gate?.ctx ?? {
      clock: deps.clock, tz: deps.tz, actorUserId: input.recipientUserId, actorKind: "ha",
    };
    const work: CompletionInput = {
      requestId: input.requestId,
      occurrenceId: input.occurrenceId,
      completedAtMs: ctx.clock.now(),
      performedByUserId: input.recipientUserId,
      recordedByUserId: input.recipientUserId,
      source: "notification_action",
    };
    return gate ? completeOccurrenceInTx(gate.tx, ctx, work) : completeOccurrence(deps.handle, ctx, work);
  };
}

/** Every live (non-voided) completion of a plan, newest first — what `last_completion_id` tracks. */
export function planCompletions(tx: Db, planId: string): CompletionRow[] {
  return tx
    .select()
    .from(completion)
    .where(and(eq(completion.planId, planId), isNull(completion.voidedAtMs)))
    .orderBy(desc(completion.completedAtMs), desc(completion.id))
    .all();
}
