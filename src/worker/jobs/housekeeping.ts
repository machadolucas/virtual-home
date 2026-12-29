/**
 * The hourly reaper: five short deletes and a WAL checkpoint.
 *
 * Design: `docs/design-notes/auth-security-operations.md` §7.2 (outbox retention), §3.5
 * (idempotency keys), §10 (operational hygiene).
 *
 * Everything here is *transport or cache*, never household data. Nothing in this file may delete
 * anything a human entered:
 *
 *  - `event_outbox` older than 10 min — a transport, not a log. The cursor is deliberately left
 *    alone (`pruneOutbox`): rewinding it would make every connected browser resync.
 *  - ordinary `idempotency_key` rows older than 24 h. Durable receipts, including system saves, are retained.
 *  - terminal `ha_control_command` rows older than 7 days — short-lived transport receipts.
 *  - `session` rows past `expiresAt` — Better Auth checks expiry on read, so these are dead
 *    weight, and a table full of them makes the security page unreadable.
 *  - `verification` rows past `expiresAt` — abandoned WebAuthn challenges (one per login page
 *    load) and unused reset tokens; nothing else removes them (`src/server/auth/expiry.ts`).
 *  - `PRAGMA wal_checkpoint(PASSIVE)` — PASSIVE, not TRUNCATE: it never blocks the web process's
 *    readers, and a checkpoint that cannot run right now runs on the next pass.
 */
import { and, inArray, lt, lte, notLike } from "drizzle-orm";
import { alignmentAttempt } from "@/db/schema/alignmentAttempts";
import { ALIGNMENT_ATTEMPT_RETENTION_MS } from "@/server/alignment-attempts/retention";
import { writeTx, type DbHandle } from "@/db/client";
import { haControlCommand } from "@/db/schema/ha";
import {
  idempotencyKey, BATTERY_BATCH_RECEIPT_PREFIX, EQUIPMENT_CATEGORY_RECEIPT_PREFIX,
  PART_CREATE_RECEIPT_PREFIX, ENDPOINT_CREATE_RECEIPT_PREFIX, EQUIPMENT_CREATE_RECEIPT_PREFIX,
  EQUIPMENT_FROM_FILE_RECEIPT_PREFIX, PLAN_FROM_FILE_RECEIPT_PREFIX, MANUAL_SHARE_RECEIPT_PREFIX,
  SERVICE_RECORD_RECEIPT_PREFIX, PURCHASE_RECEIPT_PREFIX, SHOPPING_REQUEST_RECEIPT_PREFIX,
  SUPPLIER_CREATE_RECEIPT_PREFIX, SUPPLIER_EDIT_RECEIPT_PREFIX, SYSTEM_ROUTES_RECEIPT_PREFIX, SYSTEM_SAVE_RECEIPT_PREFIX,
} from "@/db/schema/system";
import type { Clock } from "@/domain/time";
import { deleteExpiredSessions, deleteExpiredVerifications } from "@/server/auth/expiry";
import { pruneOutbox } from "@/server/events/outbox";
import { log } from "@/server/log";
import { startIntervalJob, type Job } from "./interval";

/** The outbox is a transport; the SSE hub replays at most a few minutes. */
export const OUTBOX_RETENTION_MS = 600_000;
/** §3.5: a stored server-action result is replayable for a day. */
export const IDEMPOTENCY_RETENTION_MS = 86_400_000;
export const HA_CONTROL_RETENTION_MS = 7 * 86_400_000;
export const HOUSEKEEPING_INTERVAL_MS = 3_600_000;

export interface HousekeepingInput {
  handle: DbHandle;
  clock: Clock;
  outboxRetentionMs?: number;
  idempotencyRetentionMs?: number;
  haControlRetentionMs?: number;
  /** Skip the checkpoint (tests on `:memory:`, where there is no WAL). */
  checkpoint?: boolean;
}

export interface HousekeepingResult {
  outboxDeleted: number;
  idempotencyDeleted: number;
  haControlsDeleted: number;
  alignmentAttemptsDeleted: number;
  sessionsDeleted: number;
  verificationsDeleted: number;
  /** `true` when the checkpoint ran without error. */
  checkpointed: boolean;
}

/**
 * One housekeeping pass. Each delete is its own short `writeTx` (AGENTS.md rule 3) so the single
 * WAL writer is never held for the whole pass.
 */
export function runHousekeeping(input: HousekeepingInput): HousekeepingResult {
  const { handle, clock } = input;
  const now = clock.now();
  const outboxRetentionMs = input.outboxRetentionMs ?? OUTBOX_RETENTION_MS;
  const idempotencyRetentionMs = input.idempotencyRetentionMs ?? IDEMPOTENCY_RETENTION_MS;
  const haControlRetentionMs = input.haControlRetentionMs ?? HA_CONTROL_RETENTION_MS;

  const outboxDeleted = writeTx(handle.db, (tx) => pruneOutbox(tx, now - outboxRetentionMs));

  const idempotencyDeleted = writeTx(handle.db, (tx) => {
    const result = tx
      .delete(idempotencyKey)
      .where(and(
        lt(idempotencyKey.createdAtMs, now - idempotencyRetentionMs),
        notLike(idempotencyKey.key, `${SYSTEM_SAVE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${SYSTEM_ROUTES_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${BATTERY_BATCH_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${EQUIPMENT_CATEGORY_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${PART_CREATE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${ENDPOINT_CREATE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${EQUIPMENT_CREATE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${EQUIPMENT_FROM_FILE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${PLAN_FROM_FILE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${SUPPLIER_CREATE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${SUPPLIER_EDIT_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${PURCHASE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${SHOPPING_REQUEST_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${MANUAL_SHARE_RECEIPT_PREFIX}%`),
        notLike(idempotencyKey.key, `${SERVICE_RECORD_RECEIPT_PREFIX}%`),
      ))
      .run();
    return Number(result.changes ?? 0);
  });

  const sessionsDeleted = writeTx(handle.db, (tx) => deleteExpiredSessions(tx, now));
  const alignmentAttemptsDeleted = writeTx(handle.db, tx => tx.delete(alignmentAttempt)
    .where(lte(alignmentAttempt.startedAtMs, now - ALIGNMENT_ATTEMPT_RETENTION_MS)).run().changes);

  const verificationsDeleted = writeTx(handle.db, (tx) => deleteExpiredVerifications(tx, now));

  const haControlsDeleted = writeTx(handle.db, (tx) => {
    const result = tx
      .delete(haControlCommand)
      .where(
        and(
          inArray(haControlCommand.state, ["sent", "failed", "expired"]),
          lt(haControlCommand.createdAtMs, now - haControlRetentionMs),
        ),
      )
      .run();
    return Number(result.changes ?? 0);
  });

  let checkpointed = false;
  if (input.checkpoint !== false) {
    try {
      handle.sqlite.pragma("wal_checkpoint(PASSIVE)");
      checkpointed = true;
    } catch (err) {
      // A busy checkpoint is normal, not an incident: the next pass takes it.
      log.debug({ err }, "wal checkpoint skipped");
    }
  }

  return {
    alignmentAttemptsDeleted,
    outboxDeleted,
    idempotencyDeleted,
    haControlsDeleted,
    sessionsDeleted,
    verificationsDeleted,
    checkpointed,
  };
}

export interface HousekeepingJobOptions extends HousekeepingInput {
  intervalMs?: number;
  logger?: Pick<typeof log, "debug" | "info" | "warn">;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export function startHousekeepingJob(options: HousekeepingJobOptions): Job {
  const logger = options.logger ?? log;
  return startIntervalJob({
    name: "housekeeping",
    intervalMs: options.intervalMs ?? HOUSEKEEPING_INTERVAL_MS,
    run: () => {
      const result = runHousekeeping(options);
      if (
        result.outboxDeleted +
          result.alignmentAttemptsDeleted +
          result.idempotencyDeleted +
          result.haControlsDeleted +
          result.sessionsDeleted +
          result.verificationsDeleted >
        0
      ) {
        logger.debug({ ...result }, "housekeeping");
      }
    },
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.setTimeoutFn ? { setTimeoutFn: options.setTimeoutFn } : {}),
    ...(options.clearTimeoutFn ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
  });
}
