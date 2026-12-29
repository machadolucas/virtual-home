/**
 * Inventory: the append-only stock ledger and everything that writes to it.
 *
 * Design: `docs/design-notes/domain-scheduling-inventory.md` §1.8 and §5.
 *
 * The one rule the whole module exists to protect:
 *
 *     available(part) = SUM(stock_transaction.qty_milli WHERE part_id = part)
 *
 * — full stop. There is no `+ kits × ratio` term anywhere, so opening a box is an explicit,
 * audited "kit explode" (`explodeKit`) rather than a derivation. Nothing here ever UPDATEs or
 * DELETEs a ledger row: a mistake is corrected by a mirror row that points at the original with
 * `reverses_transaction_id`, and the unique index on that column makes double reversal impossible.
 *
 * Every function takes a `tx` that is already inside `writeTx()` (AGENTS.md rule 3); the top-level
 * entry points that open their own transaction live in `completion.ts` and `condition.ts`.
 */
import { and, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { newId } from "@/db/ids";
import {
  appAlert,
  assetConsumable,
  auditLog,
  conditionRule,
  kitComponent,
  maintenanceOccurrence,
  part,
  partLot,
  partStock,
  planMaterial,
  procedureMaterial,
  storagePlace,
  stockTransaction,
  type AppAlertKind,
  type AppAlertSeverity,
  type ConsumableRole,
  type StockTransactionKind,
  type StockTransactionReason,
} from "@/db/schema";
import { NotFoundError, ValidationError, ConflictError } from "@/domain/errors";
import { localDateOf, type Clock, type LocalDate } from "@/domain/time";

/** The actor + calendar context every write in this module needs. Mirrors `occurrence.ts`. */
export interface DomainContext {
  clock: Clock;
  tz: string;
  actorUserId: string | null;
  actorKind: "user" | "worker" | "system" | "ha";
}

export type PartRow = typeof part.$inferSelect;
export type PartLotRow = typeof partLot.$inferSelect;
export type StockTransactionRow = typeof stockTransaction.$inferSelect;
export type AppAlertRow = typeof appAlert.$inferSelect;

/** One part's balance, straight off the `part_stock` view (no cache table, no drift). */
export interface StockLevel {
  partId: string;
  /** Every ledger row, including rows dated in the future. */
  onHandMilli: number;
  /** Excludes future-dated rows (a purchase recorded ahead of delivery). */
  effectiveMilli: number;
  lastMovementMs: number | null;
}

/* -------------------------------------------------------------------------------------------------
 * Reading
 * ---------------------------------------------------------------------------------------------- */

export function getPart(tx: Db, partId: string): PartRow {
  const row = tx.select().from(part).where(eq(part.id, partId)).get();
  if (!row) throw new NotFoundError("part", partId);
  return row;
}

/** `getStock` for one part. Throws `NotFoundError` for an unknown part id. */
export function getStock(tx: Db, partId: string): StockLevel {
  const row = tx.select().from(partStock).where(eq(partStock.partId, partId)).get();
  if (!row) throw new NotFoundError("part", partId);
  return {
    partId: row.partId,
    onHandMilli: row.onHandMilli,
    effectiveMilli: row.effectiveMilli,
    lastMovementMs: row.lastMovementMs ?? null,
  };
}

/**
 * All recorded movements, including future receipts. For physical use on a task use
 * `completionStock`, which takes the work date and the household's current date.
 */
export function availableMilli(tx: Db, partId: string, lotId?: string | null): number {
  const where =
    lotId === undefined || lotId === null
      ? eq(stockTransaction.partId, partId)
      : and(eq(stockTransaction.partId, partId), eq(stockTransaction.lotId, lotId));
  const row = tx
    .select({ total: sql<number>`COALESCE(SUM(${stockTransaction.qtyMilli}), 0)` })
    .from(stockTransaction)
    .where(where)
    .get();
  return row?.total ?? 0;
}

/** Physical stock on a household calendar day. Date-only receipts use a synthetic noon timestamp. */
export function shelfBalancesOn(tx: Db, partId: string, day: LocalDate) {
  const rows = tx.select({ lotId: stockTransaction.lotId, qty: sql<number>`SUM(${stockTransaction.qtyMilli})` })
    .from(stockTransaction)
    .where(and(eq(stockTransaction.partId, partId), lte(stockTransaction.occurredLocalDate, day)))
    .groupBy(stockTransaction.lotId).all();
  const lots = new Map<string, number>();
  let totalMilli = 0;
  for (const row of rows) {
    totalMilli += row.qty;
    if (row.lotId !== null) lots.set(row.lotId, row.qty);
  }
  return { totalMilli, lots };
}

export function shelfBalanceOn(tx: Db, partId: string, day: LocalDate, lotId?: string | null): number {
  const balances = shelfBalancesOn(tx, partId, day);
  return lotId ? balances.lots.get(lotId) ?? 0 : balances.totalMilli;
}

/** A backdated deduction changes every subsequent day's balance. Reserve the lowest balance
 * through today, including any dip between two receipts. Days with no movements need no rows. */
function completionBalances(tx: Db, partId: string, day: LocalDate, today: LocalDate) {
  const opening = shelfBalancesOn(tx, partId, day);
  const lots = new Map<string | null, number>(opening.lots);
  let unassigned = opening.totalMilli;
  for (const balance of lots.values()) unassigned -= balance;
  lots.set(null, unassigned);
  if (day === today) return { lots, totalMilli: opening.totalMilli };

  const movements = tx.select({
    day: stockTransaction.occurredLocalDate,
    lotId: stockTransaction.lotId,
    qty: sql<number>`sum(${stockTransaction.qtyMilli})`,
  }).from(stockTransaction)
    .where(and(eq(stockTransaction.partId, partId), gt(stockTransaction.occurredLocalDate, day),
      lte(stockTransaction.occurredLocalDate, today)))
    .groupBy(stockTransaction.occurredLocalDate, stockTransaction.lotId)
    .orderBy(stockTransaction.occurredLocalDate).all();
  const running = new Map(lots);
  let total = opening.totalMilli;
  let lowest = total;
  let previous = day;
  for (const movement of movements) {
    // Sample the whole shelf once per day, after all that day's lots have moved.
    if (movement.day !== previous) lowest = Math.min(lowest, total);
    previous = movement.day;
    total += movement.qty;
    const balance = (running.get(movement.lotId) ?? 0) + movement.qty;
    running.set(movement.lotId, balance);
    lots.set(movement.lotId, Math.min(lots.get(movement.lotId) ?? 0, balance));
  }
  return { lots, totalMilli: Math.min(lowest, total) };
}

function requirePartLot(tx: Db, partId: string, lotId: string): PartLotRow {
  const lot = tx.select().from(partLot).where(eq(partLot.id, lotId)).get();
  if (!lot) throw new NotFoundError("part_lot", lotId);
  if (lot.partId !== partId) {
    throw new ValidationError("lot_part_mismatch", "the lot belongs to a different part", {
      lotId, lotPartId: lot.partId, partId,
    });
  }
  return lot;
}

/** Preview and commit use the same one-lot decision. A whole-shelf count can lower the
 * available total without naming the affected lot, so both limits apply. */
export function completionStock(
  tx: Db,
  part: Pick<PartRow, "id" | "tracksLots">,
  qtyMilli: number,
  day: LocalDate,
  today: LocalDate = day,
  options: { lotId?: string | null; reserved?: ReadonlyMap<string | null, number> } = {},
): { lotId: string | null; lotLabel: string | null; availableMilli: number } {
  // The small clock-skew allowance for "now" must never unlock tomorrow's delivery.
  const cutoff = day > today ? today : day;
  const balances = completionBalances(tx, part.id, cutoff, today);
  let total = balances.totalMilli;
  if (options.reserved) for (const amount of options.reserved.values()) total -= amount;
  const named = (lot: PartLotRow) => ({
    lotId: lot.id,
    lotLabel: lot.label,
    availableMilli: Math.min(total, balances.lots.get(lot.id) ?? 0),
  });
  if (options.lotId != null) return named(requirePartLot(tx, part.id, options.lotId));
  if (!part.tracksLots) return { lotId: null, lotLabel: null, availableMilli: total };

  const candidates = tx.select().from(partLot).where(eq(partLot.partId, part.id)).all()
    .filter(lot => !options.reserved?.has(lot.id) && (!lot.purchasedOn || lot.purchasedOn <= cutoff))
    .sort(compareLots)
    .map(named);
  // Unlabelled purchases are valid, but cannot stand in for the sum of several labelled lots.
  const unassigned = {
    lotId: null,
    lotLabel: null,
    availableMilli: Math.min(total, Math.max(0, balances.lots.get(null) ?? 0)),
  };
  const choices = [...candidates, unassigned];
  const choice = choices.find(row => row.availableMilli > 0 && row.availableMilli >= qtyMilli)
    ?? choices.find(row => row.availableMilli > 0)
    ?? unassigned;
  return qtyMilli === 0 ? { ...choice, lotId: null, lotLabel: null } : choice;
}

/** Most recent ledger rows for a part, newest first. */
export function stockHistory(tx: Db, partId: string, limit = 50): StockTransactionRow[] {
  return tx
    .select()
    .from(stockTransaction)
    .where(eq(stockTransaction.partId, partId))
    .orderBy(desc(stockTransaction.occurredAtMs), desc(stockTransaction.createdAtMs))
    .limit(limit)
    .all();
}

/* -------------------------------------------------------------------------------------------------
 * Alerts (the `app_alert` table lives in this module's schema file)
 * ---------------------------------------------------------------------------------------------- */

export interface RaiseAlertInput {
  kind: AppAlertKind;
  severity: AppAlertSeverity;
  title: string;
  body?: string | null;
  entityTable?: string | null;
  entityId?: string | null;
  /** Stable per real-world problem — re-raising bumps the counters instead of adding noise. */
  dedupeKey: string;
}

/**
 * Raise (or re-raise) an in-app alert. Idempotent per `dedupeKey` while unresolved, which is what
 * the partial unique index buys us.
 */
export function raiseAlert(tx: Db, ctx: DomainContext, input: RaiseAlertInput): AppAlertRow {
  const now = ctx.clock.now();
  const existing = tx
    .select()
    .from(appAlert)
    .where(and(eq(appAlert.dedupeKey, input.dedupeKey), isNull(appAlert.resolvedAtMs)))
    .get();

  if (existing) {
    const updated = tx
      .update(appAlert)
      .set({
        lastSeenAtMs: now,
        seenCount: existing.seenCount + 1,
        title: input.title,
        body: input.body ?? existing.body,
      })
      .where(eq(appAlert.id, existing.id))
      .returning()
      .get();
    return updated;
  }

  return tx
    .insert(appAlert)
    .values({
      id: newId(),
      kind: input.kind,
      severity: input.severity,
      entityTable: input.entityTable ?? null,
      entityId: input.entityId ?? null,
      title: input.title,
      body: input.body ?? null,
      dedupeKey: input.dedupeKey,
      firstSeenAtMs: now,
      lastSeenAtMs: now,
      seenCount: 1,
    })
    .returning()
    .get();
}

export function negativeStockAlertKey(partId: string): string {
  return `negative_stock:part:${partId}`;
}

export function raiseNegativeStockAlert(
  tx: Db,
  ctx: DomainContext,
  partRow: Pick<PartRow, "id" | "name" | "unit" | "isKit">,
  balanceMilli: number,
  lotId: string | null,
  source: string,
): AppAlertRow | null {
  if (balanceMilli >= 0) return null;
  const unit = partRow.isKit ? (balanceMilli === -1000 ? "kit" : "kits") : partRow.unit;
  const balance = `${balanceMilli / 1000} ${unit}`;
  const lot = lotId ? tx.select({ label: partLot.label }).from(partLot).where(eq(partLot.id, lotId)).get() : null;
  const ledger = lot ? `lot “${lot.label}”` : "the stock balance";
  return raiseAlert(tx, ctx, {
    kind: "negative_stock",
    severity: "warning",
    title: `Stock discrepancy for ${partRow.name}`,
    body: `${source} left ${ledger} at ${balance}. Choose Count stock${lotId === null ? "" : " and select the lot"}, then enter how much you find.`,
    entityTable: "part",
    entityId: partRow.id,
    dedupeKey: negativeStockAlertKey(partRow.id),
  });
}

/** Mark every unresolved alert with this dedupe key resolved. */
export function resolveAlert(tx: Db, ctx: DomainContext, dedupeKey: string): number {
  const rows = tx
    .update(appAlert)
    .set({ resolvedAtMs: ctx.clock.now() })
    .where(and(eq(appAlert.dedupeKey, dedupeKey), isNull(appAlert.resolvedAtMs)))
    .returning()
    .all();
  return rows.length;
}

/* -------------------------------------------------------------------------------------------------
 * Audit
 *
 * `writeAudit` lives here rather than in a module of its own because this file is the lowest layer
 * of the completion/inventory/condition slice — `assets.ts`, `completion.ts` and `condition.ts` all
 * import it, and it must not import them back.
 * ---------------------------------------------------------------------------------------------- */

export interface WriteAuditInput {
  entityTable: string;
  entityId: string;
  /** `'created'`, `'updated'`, `'completed'`, `'stock_adjusted'`, … */
  action: string;
  summary: string;
  /** `{ field: [before, after] }` — only for `action = 'updated'`. */
  changes?: Record<string, [unknown, unknown]>;
  requestId?: string | null;
}

export type AuditLogRow = typeof auditLog.$inferSelect;

/** One `audit_log` row per meaningful transition. Never written by a trigger — a trigger cannot
 * see the actor. */
export function writeAudit(tx: Db, ctx: DomainContext, input: WriteAuditInput): AuditLogRow {
  return tx
    .insert(auditLog)
    .values({
      id: newId(),
      atMs: ctx.clock.now(),
      actorKind: ctx.actorKind,
      actorUserId: ctx.actorUserId,
      entityTable: input.entityTable,
      entityId: input.entityId,
      action: input.action,
      summary: input.summary,
      changesJson: input.changes ? JSON.stringify(input.changes) : null,
      requestId: input.requestId ?? null,
    })
    .returning()
    .get();
}

/* -------------------------------------------------------------------------------------------------
 * Writing the ledger
 * ---------------------------------------------------------------------------------------------- */

/** Kinds whose quantity must be positive (schema CHECK + `kit_explode_in`). */
const POSITIVE_KINDS: ReadonlySet<StockTransactionKind> = new Set([
  "purchase",
  "initial_count",
  "kit_explode_in",
]);

/** Kinds whose quantity must be negative. `consumption` is also a schema CHECK. */
const NEGATIVE_KINDS: ReadonlySet<StockTransactionKind> = new Set([
  "consumption",
  "kit_explode_out",
  "disposal",
]);

export interface RecordTransactionInput {
  partId: string;
  lotId?: string | null;
  storagePlaceId?: string | null;
  /** Explicitly leave storage unassigned when no storage place was provided. */
  leaveStorageUnset?: true;
  /** Signed thousandths; never zero. */
  qtyMilli: number;
  kind: StockTransactionKind;
  reason: StockTransactionReason;
  occurrenceId?: string | null;
  completionId?: string | null;
  transactionGroupId?: string | null;
  reversesTransactionId?: string | null;
  unitPriceCents?: number | null;
  /** When it physically happened; defaults to now. May be backdated. */
  occurredAtMs?: number;
  notes?: string | null;
}

/**
 * Append one row to the ledger. The only place in the codebase that inserts into
 * `stock_transaction`, so every sign rule and every lot/storage guard is enforced exactly once.
 */
export function recordTransaction(
  tx: Db,
  ctx: DomainContext,
  input: RecordTransactionInput,
): StockTransactionRow {
  const { qtyMilli, kind, reason } = input;

  if (!Number.isInteger(qtyMilli)) {
    throw new ValidationError("qty_not_integer", "qty_milli must be an integer number of thousandths", {
      qtyMilli,
    });
  }
  if (qtyMilli === 0) {
    throw new ValidationError("qty_zero", "a ledger row with qty_milli = 0 says nothing");
  }
  if (POSITIVE_KINDS.has(kind) && qtyMilli < 0) {
    throw new ValidationError("qty_sign", `${kind} requires a positive qty_milli`, { kind, qtyMilli });
  }
  if (NEGATIVE_KINDS.has(kind) && qtyMilli > 0) {
    throw new ValidationError("qty_sign", `${kind} requires a negative qty_milli`, { kind, qtyMilli });
  }

  const partRow = getPart(tx, input.partId);
  if (partRow.trackingMode === "discrete" && qtyMilli % 1000 !== 0) {
    throw new ValidationError(
      "qty_not_whole_unit",
      "a discrete part moves in whole units (multiples of 1000)",
      { partId: partRow.id, qtyMilli },
    );
  }

  const lotId = input.lotId ?? null;
  if (lotId !== null) requirePartLot(tx, partRow.id, lotId);

  const storagePlaceId = input.storagePlaceId ?? (input.leaveStorageUnset ? null : partRow.defaultStoragePlaceId);
  if (storagePlaceId !== null) {
    const place = tx.select().from(storagePlace).where(eq(storagePlace.id, storagePlaceId)).get();
    if (!place) throw new NotFoundError("storage_place", storagePlaceId);
  }

  if (input.reversesTransactionId) {
    const original = tx
      .select()
      .from(stockTransaction)
      .where(eq(stockTransaction.id, input.reversesTransactionId))
      .get();
    if (!original) throw new NotFoundError("stock_transaction", input.reversesTransactionId);
    const already = tx
      .select({ id: stockTransaction.id })
      .from(stockTransaction)
      .where(eq(stockTransaction.reversesTransactionId, input.reversesTransactionId))
      .get();
    if (already) {
      throw new ConflictError("already_reversed", "that ledger row has already been reversed", {
        transactionId: input.reversesTransactionId,
        reversalId: already.id,
      });
    }
  }

  const occurredAtMs = input.occurredAtMs ?? ctx.clock.now();

  return tx
    .insert(stockTransaction)
    .values({
      id: newId(),
      partId: partRow.id,
      lotId,
      storagePlaceId,
      qtyMilli,
      kind,
      reason,
      occurrenceId: input.occurrenceId ?? null,
      completionId: input.completionId ?? null,
      transactionGroupId: input.transactionGroupId ?? null,
      reversesTransactionId: input.reversesTransactionId ?? null,
      unitPriceCents: input.unitPriceCents ?? null,
      occurredAtMs,
      occurredLocalDate: localDateOf(occurredAtMs, ctx.tz),
      notes: input.notes ?? null,
      createdAtMs: ctx.clock.now(),
      createdBy: ctx.actorUserId,
    })
    .returning()
    .get();
}

export interface PurchaseInput {
  partId: string;
  qtyMilli: number;
  lotId?: string | null;
  storagePlaceId?: string | null;
  leaveStorageUnset?: true;
  unitPriceCents?: number | null;
  occurredAtMs?: number;
  notes?: string | null;
}

/** Goods arrived. */
export function purchase(tx: Db, ctx: DomainContext, input: PurchaseInput): StockTransactionRow {
  return recordTransaction(tx, ctx, { ...input, kind: "purchase", reason: "purchase" });
}

export interface AdjustStockTakeInput {
  partId: string;
  /** What was actually on the shelf, in thousandths. */
  countedMilli: number;
  /** Ledger balance reviewed before counting, for this part or the selected lot. */
  expectedBalanceMilli?: number;
  notes?: string | null;
  lotId?: string | null;
  occurredAtMs?: number;
}

/**
 * A stock take. Writes the **delta** (`counted - recorded`), never an UPDATE — the ledger stays the
 * single source of the number. Returns `null` when the count already matches (nothing to record).
 */
export function adjustStockTake(
  tx: Db,
  ctx: DomainContext,
  input: AdjustStockTakeInput,
): StockTransactionRow | null {
  if (!Number.isInteger(input.countedMilli) || input.countedMilli < 0) {
    throw new ValidationError("counted_invalid", "countedMilli must be a non-negative integer", {
      countedMilli: input.countedMilli,
    });
  }
  const occurredAtMs = input.occurredAtMs ?? ctx.clock.now();
  const recorded = shelfBalanceOn(tx, input.partId, localDateOf(occurredAtMs, ctx.tz), input.lotId);
  if (input.expectedBalanceMilli !== undefined && recorded !== input.expectedBalanceMilli) {
    throw new ConflictError("stock_count_balance_changed", "The ledger balance changed while counting", {
      expectedBalanceMilli: input.expectedBalanceMilli,
      currentBalanceMilli: recorded,
    });
  }
  const delta = input.countedMilli - recorded;
  if (delta === 0) return null;

  const counted = `counted ${input.countedMilli} milli (recorded ${recorded} milli)`;
  return recordTransaction(tx, ctx, {
    partId: input.partId,
    lotId: input.lotId ?? null,
    qtyMilli: delta,
    kind: "adjustment",
    reason: "stock_take",
    occurredAtMs,
    notes: input.notes ? `${input.notes} — ${counted}` : counted,
  });
}

export interface ExplodeKitInput {
  kitPartId: string;
  /** Whole kits to open. */
  count: number;
  storagePlaceId?: string | null;
  occurredAtMs?: number;
  notes?: string | null;
}

export interface KitExplodeResult {
  groupId: string;
  /** The kit consumption row. */
  kitRow: StockTransactionRow;
  /** One addition per component. */
  componentRows: StockTransactionRow[];
}

/**
 * Open a box. One consumption of the kit plus one addition per component, all sharing a
 * `transaction_group_id`, in this one transaction. After the explode the components have stock and
 * the kit does not — which is precisely why nothing double counts.
 */
export function explodeKit(tx: Db, ctx: DomainContext, input: ExplodeKitInput): KitExplodeResult {
  const { count } = input;
  if (!Number.isInteger(count) || count <= 0) {
    throw new ValidationError("count_invalid", "count must be a positive whole number of kits", {
      count,
    });
  }
  const kit = getPart(tx, input.kitPartId);
  if (!kit.isKit) {
    throw new ValidationError("not_a_kit", "that part is not a kit", { partId: kit.id });
  }
  const components = tx
    .select()
    .from(kitComponent)
    .where(eq(kitComponent.kitPartId, kit.id))
    .all();
  if (components.length === 0) {
    throw new ValidationError("kit_empty", "the kit has no kit_component rows", { partId: kit.id });
  }

  const groupId = newId();
  const occurredAtMs = input.occurredAtMs ?? ctx.clock.now();
  const notes = input.notes ?? `kit explode ×${count}`;

  const kitRow = recordTransaction(tx, ctx, {
    partId: kit.id,
    qtyMilli: -count * 1000,
    kind: "kit_explode_out",
    reason: "kit_explode",
    transactionGroupId: groupId,
    storagePlaceId: input.storagePlaceId ?? null,
    occurredAtMs,
    notes,
  });

  const componentRows = components.map((component) =>
    recordTransaction(tx, ctx, {
      partId: component.componentPartId,
      qtyMilli: component.qtyMilli * count,
      kind: "kit_explode_in",
      reason: "kit_explode",
      transactionGroupId: groupId,
      storagePlaceId: input.storagePlaceId ?? null,
      occurredAtMs,
      notes,
    }),
  );

  return { groupId, kitRow, componentRows };
}

export interface UndoExplodeResult {
  groupId: string;
  reversalGroupId: string;
  rows: StockTransactionRow[];
}

/** The mirror-image group: the kit comes back, the components go away. */
export function undoExplode(tx: Db, ctx: DomainContext, groupId: string, kitPartId?: string): UndoExplodeResult {
  const original = tx
    .select()
    .from(stockTransaction)
    .where(eq(stockTransaction.transactionGroupId, groupId))
    .all();
  if (original.length === 0) throw new NotFoundError("stock_transaction group", groupId);
  if (original.some((row) => row.reason !== "kit_explode")) {
    throw new ValidationError("not_a_kit_explode", "that transaction group is not a kit explode", {
      groupId,
    });
  }

  if (kitPartId !== undefined && !original.some((row) => row.partId === kitPartId && row.kind === "kit_explode_out")) {
    throw new NotFoundError("stock_transaction group", groupId);
  }
  const reversalGroupId = newId();
  const occurredAtMs = ctx.clock.now();
  const rows = original.map((row) =>
    recordTransaction(tx, ctx, {
      partId: row.partId,
      lotId: row.lotId,
      storagePlaceId: row.storagePlaceId,
      qtyMilli: -row.qtyMilli,
      kind: row.qtyMilli < 0 ? "kit_explode_in" : "kit_explode_out",
      reason: "kit_explode_undo",
      transactionGroupId: reversalGroupId,
      reversesTransactionId: row.id,
      occurredAtMs,
      notes: `undo of kit explode ${groupId}`,
    }),
  );

  return { groupId, reversalGroupId, rows };
}

export interface SetEstimateInput {
  lotId: string;
  partId?: string;
  expectedLot?: { updatedAtMs: number; estimatePct: number | null };
  /** 0…100. */
  estimatePct: number;
  occurredAtMs?: number;
  notes?: string | null;
}

export interface SetEstimateResult {
  lot: PartLotRow;
  /** The delta row; `null` when the ledger already matched the new percentage. */
  transaction: StockTransactionRow | null;
  /** Today's signed physical balance, even if the dial has reached its 0% or 100% limit. */
  remainingMilli: number;
}

function estimatedPercentage(remainingMilli: number, initialQtyMilli: number): number {
  return Math.min(100, Math.max(0, Math.round((remainingMilli / initialQtyMilli) * 100)));
}

function writeEstimate(tx: Db, ctx: DomainContext, lotId: string, estimatePct: number, now: number): PartLotRow {
  return tx.update(partLot)
    .set({ estimatePct, updatedAtMs: now, updatedBy: ctx.actorUserId })
    .where(eq(partLot.id, lotId)).returning().get();
}

/** Recompute the display after a completion, correction or void. The ledger movement has
 * already happened, so never issue a second adjustment for the rounded percentage. */
export function refreshLotEstimate(tx: Db, ctx: DomainContext, lotId: string, now: number): void {
  const lot = tx.select().from(partLot).where(eq(partLot.id, lotId)).get();
  if (!lot?.initialQtyMilli || getPart(tx, lot.partId).trackingMode !== "estimated") return;
  const balance = shelfBalanceOn(tx, lot.partId, localDateOf(now, ctx.tz), lotId);
  writeEstimate(tx, ctx, lotId, estimatedPercentage(balance, lot.initialQtyMilli), now);
}

/**
 * Adjust the lot on the day the estimate was made. Later movements still count toward
 * today's remaining amount. Receipts after today cannot alter the current estimate.
 */
export function setEstimate(
  tx: Db,
  ctx: DomainContext,
  input: SetEstimateInput,
): SetEstimateResult {
  const { estimatePct } = input;
  if (!Number.isInteger(estimatePct) || estimatePct < 0 || estimatePct > 100) {
    throw new ValidationError("estimate_pct_invalid", "estimatePct must be an integer 0…100", {
      estimatePct,
    });
  }
  const lot = tx.select().from(partLot).where(eq(partLot.id, input.lotId)).get();
  if (!lot) throw new NotFoundError("part_lot", input.lotId);
  if (input.partId !== undefined && lot.partId !== input.partId) {
    throw new ValidationError("lot_part_mismatch", "The lot belongs to a different supply.");
  }
  const expected = input.expectedLot;
  if (expected && (!lot.isOpen || lot.updatedAtMs !== expected.updatedAtMs || lot.estimatePct !== expected.estimatePct)) {
    throw new ConflictError("estimate_lot_changed", "The lot changed while its estimate was open.");
  }
  const partRow = getPart(tx, lot.partId);
  if (partRow.trackingMode !== "estimated") {
    throw new ValidationError("part_not_estimated", "only an estimated part carries a percentage", {
      partId: partRow.id,
      trackingMode: partRow.trackingMode,
    });
  }
  if (lot.initialQtyMilli === null || lot.initialQtyMilli <= 0) {
    throw new ValidationError(
      "lot_initial_qty_missing",
      "a percentage needs the lot's initial quantity to mean anything",
      { lotId: lot.id },
    );
  }

  const now = ctx.clock.now();
  const today = localDateOf(now, ctx.tz);
  const occurredAtMs = input.occurredAtMs ?? now;
  const day = localDateOf(occurredAtMs, ctx.tz);
  const measured = Math.round((lot.initialQtyMilli * estimatePct) / 100);
  const delta = measured - shelfBalanceOn(tx, lot.partId, day, lot.id);

  const transaction =
    delta === 0
      ? null
      : recordTransaction(tx, ctx, {
          partId: lot.partId,
          lotId: lot.id,
          qtyMilli: delta,
          kind: "estimate_update",
          reason: "estimate_update",
          occurredAtMs,
          notes: input.notes ?? `estimate set to ${estimatePct}%`,
        });

  const remainingMilli = day === today ? measured : shelfBalanceOn(tx, lot.partId, today, lot.id);
  const currentPct = day === today ? estimatePct : estimatedPercentage(remainingMilli, lot.initialQtyMilli);
  const updated = day > today || (transaction === null && lot.estimatePct === currentPct)
    ? lot
    : writeEstimate(tx, ctx, lot.id, currentPct, now);

  return { lot: updated, transaction, remainingMilli };
}

/**
 * Reverse one ledger row. Never an UPDATE: a mirror `correction` row points at the original, and
 * `UNIQUE(reverses_transaction_id)` makes a second reversal physically impossible.
 */
export function reverseTransaction(
  tx: Db,
  ctx: DomainContext,
  txnId: string,
  reason: StockTransactionReason = "manual_correction",
  notes?: string | null,
  partId?: string,
): StockTransactionRow {
  const original = tx
    .select()
    .from(stockTransaction)
    .where(eq(stockTransaction.id, txnId))
    .get();
  if (!original || (partId !== undefined && original.partId !== partId)) throw new NotFoundError("stock_transaction", txnId);

  return recordTransaction(tx, ctx, {
    partId: original.partId,
    lotId: original.lotId,
    storagePlaceId: original.storagePlaceId,
    qtyMilli: -original.qtyMilli,
    kind: "correction",
    reason,
    occurrenceId: original.occurrenceId,
    completionId: original.completionId,
    transactionGroupId: newId(),
    reversesTransactionId: original.id,
    notes: notes ?? `reversal of ${original.kind} ${original.id}`,
  });
}

/* -------------------------------------------------------------------------------------------------
 * Expected materials
 * ---------------------------------------------------------------------------------------------- */

export type ExpectedMaterialSource = "plan" | "procedure" | "asset_consumable" | "condition_rule";

export interface ExpectedMaterial {
  partId: string;
  qtyMilli: number;
  isRequired: boolean;
  source: ExpectedMaterialSource;
  /** `asset_consumable.role`, when that is where the line came from. */
  role?: ConsumableRole;
}

/** The subset of an occurrence `expectedMaterialsFor` actually reads. */
export interface OccurrenceLike {
  id: string;
  planId: string | null;
  procedureVersionId: string | null;
  assetId: string | null;
  source: "plan" | "manual" | "condition";
  conditionRuleId: string | null;
}

export interface ExpectedMaterialsOptions {
  /**
   * `asset_consumable` roles to pull in. Condition occurrences default to `['battery']`; for plan
   * and manual work the caller says which roles its procedure declares, because the schema has no
   * place to declare them (a future `procedure_consumable_role` table would be that place).
   */
  consumableRoles?: readonly ConsumableRole[];
}

/** Unreported optional items remain on the receipt with zero actual usage. */
export function defaultCompletionMaterials(tx: Db, occurrence: OccurrenceLike) {
  return expectedMaterialsFor(tx, occurrence).map(line => ({
    partId: line.partId,
    expectedQtyMilli: line.qtyMilli,
    actualQtyMilli: line.isRequired ? line.qtyMilli : 0,
  }));
}

/**
 * `plan_material` ∪ `procedure_material` (plan wins on a conflicting `part_id`) ∪
 * `asset_consumable` for the declared roles — the resolution order of §1.7 and §6.6.
 *
 * A condition occurrence has no plan materials, so its battery lines come from
 * `asset_consumable(role = 'battery')`, falling back to the rule's `default_part_id` at quantity 1.
 */
export function expectedMaterialsFor(
  tx: Db,
  occurrence: OccurrenceLike,
  options: ExpectedMaterialsOptions = {},
): ExpectedMaterial[] {
  return expectedMaterialsForTasks(tx, [occurrence], options).get(occurrence.id)!;
}

/** Resolve one batch of tasks with at most one read per material source. Preserve the order
 * within each source so the completion form and previously offered notification actions agree. */
export function expectedMaterialsForTasks(
  tx: Db,
  tasks: readonly OccurrenceLike[],
  options: ExpectedMaterialsOptions = {},
): Map<string, ExpectedMaterial[]> {
  const rolesFor = (task: OccurrenceLike): readonly ConsumableRole[] =>
    options.consumableRoles ?? (task.source === "condition" ? ["battery"] : []);
  const planIds = new Set<string>();
  const versionIds = new Set<string>();
  const assetIds = new Set<string>();
  for (const task of tasks) {
    if (task.planId !== null) planIds.add(task.planId);
    if (task.procedureVersionId !== null) versionIds.add(task.procedureVersionId);
    if (task.assetId !== null && rolesFor(task).length) assetIds.add(task.assetId);
  }
  const plans = Map.groupBy(planIds.size ? tx.select({
    planId: planMaterial.planId, partId: planMaterial.partId,
    qtyMilli: planMaterial.qtyMilli, isRequired: planMaterial.isRequired,
  }).from(planMaterial).where(inArray(planMaterial.planId, [...planIds]))
    .orderBy(planMaterial.id).all() : [], row => row.planId);
  const versions = Map.groupBy(versionIds.size ? tx.select({
    versionId: procedureMaterial.versionId, partId: procedureMaterial.partId,
    qtyMilli: procedureMaterial.qtyMilli, isRequired: procedureMaterial.isRequired,
  }).from(procedureMaterial).where(inArray(procedureMaterial.versionId, [...versionIds]))
    .orderBy(procedureMaterial.id).all() : [], row => row.versionId);
  const assets = Map.groupBy(assetIds.size ? tx.select({
    assetId: assetConsumable.assetId, partId: assetConsumable.partId,
    qtyMilli: assetConsumable.qtyMilli, role: assetConsumable.role,
  }).from(assetConsumable).where(inArray(assetConsumable.assetId, [...assetIds]))
    .orderBy(assetConsumable.id).all() : [], row => row.assetId);

  const result = new Map<string, ExpectedMaterial[]>();
  const tasksByFallbackRule = new Map<string, string[]>();
  for (const task of tasks) {
    const lines = new Map<string, ExpectedMaterial>();
    const push = (line: ExpectedMaterial) => {
      if (!lines.has(line.partId)) lines.set(line.partId, line);
    };
    if (task.planId !== null) {
      for (const { partId, qtyMilli, isRequired } of plans.get(task.planId) ?? []) {
        push({ partId, qtyMilli, isRequired, source: "plan" });
      }
    }
    if (task.procedureVersionId !== null) {
      for (const { partId, qtyMilli, isRequired } of versions.get(task.procedureVersionId) ?? []) {
        push({ partId, qtyMilli, isRequired, source: "procedure" });
      }
    }
    if (task.assetId !== null) {
      const roles = rolesFor(task);
      for (const { partId, qtyMilli, role } of assets.get(task.assetId) ?? []) {
        if (roles.includes(role)) push({ partId, qtyMilli, isRequired: true, source: "asset_consumable", role });
      }
    }
    const resolved = [...lines.values()];
    result.set(task.id, resolved);
    // Even an optional instruction suppresses the fallback, as it does at completion.
    if (!resolved.length && task.conditionRuleId !== null) {
      const waiting = tasksByFallbackRule.get(task.conditionRuleId) ?? [];
      waiting.push(task.id);
      tasksByFallbackRule.set(task.conditionRuleId, waiting);
    }
  }

  if (tasksByFallbackRule.size) {
    const rules = tx.select({ id: conditionRule.id, defaultPartId: conditionRule.defaultPartId })
      .from(conditionRule).where(inArray(conditionRule.id, [...tasksByFallbackRule.keys()])).all();
    for (const { id, defaultPartId } of rules) {
      if (!defaultPartId) continue;
      for (const taskId of tasksByFallbackRule.get(id) ?? []) {
        result.set(taskId, [{ partId: defaultPartId, qtyMilli: 1000, isRequired: true, source: "condition_rule" }]);
      }
    }
  }
  return result;
}

/** Load an occurrence in the shape `expectedMaterialsFor` wants. */
export function loadOccurrenceLike(tx: Db, occurrenceId: string): OccurrenceLike {
  const row = tx
    .select({
      id: maintenanceOccurrence.id,
      planId: maintenanceOccurrence.planId,
      procedureVersionId: maintenanceOccurrence.procedureVersionId,
      assetId: maintenanceOccurrence.assetId,
      source: maintenanceOccurrence.source,
      conditionRuleId: maintenanceOccurrence.conditionRuleId,
    })
    .from(maintenanceOccurrence)
    .where(eq(maintenanceOccurrence.id, occurrenceId))
    .get();
  if (!row) throw new NotFoundError("maintenance_occurrence", occurrenceId);
  return row;
}

/**
 * FEFO lot choice for a part that tracks lots: the open lot expiring soonest, else the one
 * purchased earliest, else any. Returns `null` when the part has no lots at all.
 */
export function pickLot(tx: Db, partId: string): PartLotRow | null {
  return tx.select().from(partLot).where(eq(partLot.partId, partId)).all().sort(compareLots)[0] ?? null;
}

function compareLots(a: PartLotRow, b: PartLotRow): number {
  if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
  const ax = a.expiresOn ?? "9999-12-31";
  const bx = b.expiresOn ?? "9999-12-31";
  if (ax !== bx) return ax < bx ? -1 : 1;
  const ap = a.purchasedOn ?? "9999-12-31";
  const bp = b.purchasedOn ?? "9999-12-31";
  if (ap !== bp) return ap < bp ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
