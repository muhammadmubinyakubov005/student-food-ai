import type { Pool } from "pg";
import { getTelegramNotificationConfig } from "../config.js";
import { getDbPool, isPgConfigured } from "../db/pool.js";
import {
  formatManualPaymentTelegramMessage,
  sanitizeTelegramError,
  sendTelegramAdminMessage,
  TelegramFetchFn,
  TelegramPaymentPayload,
  TelegramSendResult,
} from "./telegram.js";

// ============================================================================
// Durable PostgreSQL Outbox Worker for Outbound Telegram Notifications
//
// Concurrency, Fencing & Delivery Guarantees:
// - Uses Migration 009 `public.notification_outbox` (`FOR UPDATE SKIP LOCKED`).
// - Claim happens inside a short DB transaction (never holds DB lock during HTTP).
// - Strictly monotonic `locked_until` per claim acts as a lease fencing token:
//   all completion UPDATEs require `status = 'processing' AND locked_until = $claimLease AND attempts = $claimAttempts`.
//   A stale worker returning after lease expiry updates 0 rows and NEVER overwrites
//   a newer claim or an already-`sent` row.
// - At-least-once delivery: if Telegram HTTP 200 OK succeeds and this process
//   crashes before committing `status = 'sent'`, another worker may re-send the
//   alert after `locked_until` expires. This is safe because Telegram messages
//   are strictly informational and NEVER confirm payment.
// ============================================================================

export interface OutboxRow {
  id: string;
  dedup_key: string;
  channel: string;
  order_id: string | null;
  payload: TelegramPaymentPayload;
  status: "pending" | "processing" | "sent" | "dead_letter";
  attempts: number;
  locked_until: Date | null;
  locked_until_token?: string | null;
  next_attempt_at: Date;
  last_error: string | null;
  sent_at: Date | null;
}

export function computeBackoffSeconds(attemptNumber: number): number {
  const safeAttempt = Math.max(1, Math.min(10, Math.round(attemptNumber)));
  return Math.min(300, 5 * Math.pow(2, safeAttempt - 1));
}

export async function claimNextOutboxRow(
  pool: Pool,
  leaseSeconds: number
): Promise<OutboxRow | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const res = await client.query<OutboxRow>(
      `WITH next_row AS (
         SELECT id
         FROM public.notification_outbox
         WHERE channel = 'telegram_admin'
           AND (
             (status = 'pending' AND next_attempt_at <= NOW())
             OR (status = 'processing' AND locked_until < NOW())
           )
         ORDER BY next_attempt_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE public.notification_outbox o
       SET status = 'processing',
           locked_until = GREATEST(
             NOW() + make_interval(secs => $1),
             COALESCE(o.locked_until, '-infinity'::timestamptz) + INTERVAL '1 millisecond'
           )
       FROM next_row
       WHERE o.id = next_row.id
       RETURNING o.*, o.locked_until::text AS locked_until_token`,
      [Math.max(15, Math.min(300, Math.round(leaseSeconds)))]
    );
    await client.query("COMMIT");
    return res.rows[0] ?? null;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface CompleteOutboxRowResult {
  outcome: "sent" | "retried" | "dead_lettered" | "stale_ignored";
}

/**
 * Applies the post-HTTP status transition ONLY if this worker still owns the
 * exact fenced lease (`status = 'processing' AND locked_until = row.locked_until AND attempts = row.attempts`).
 * If 0 rows are updated, the claim was superseded or already completed and is safely ignored.
 */
export async function completeOutboxRow(
  pool: Pool,
  row: OutboxRow,
  sendRes: TelegramSendResult,
  opts: { maxAttempts: number; botToken: string; logger?: Pick<Console, "warn" | "error"> }
): Promise<CompleteOutboxRowResult> {
  const logger = opts.logger ?? console;
  const claimLockedUntil = row.locked_until_token ?? row.locked_until;
  const claimAttempts = Number(row.attempts ?? 0);

  if (!claimLockedUntil) {
    return { outcome: "stale_ignored" };
  }

  if (sendRes.ok) {
    const upd = await pool.query(
      `UPDATE public.notification_outbox
       SET status = 'sent',
           sent_at = NOW(),
           locked_until = NULL,
           last_error = NULL
       WHERE id = $1
         AND status = 'processing'
         AND locked_until = $2::timestamptz
         AND attempts = $3`,
      [row.id, claimLockedUntil, claimAttempts]
    );
    if ((upd.rowCount ?? 0) === 0) {
      logger.warn(`[TelegramOutbox] row=${row.id} stale completion ignored (lease superseded)`);
      return { outcome: "stale_ignored" };
    }
    return { outcome: "sent" };
  }

  const nextAttempts = claimAttempts + 1;
  const safeError = sanitizeTelegramError(sendRes.error ?? "Delivery failed", opts.botToken);
  const shouldDeadLetter = !sendRes.retryable || nextAttempts >= opts.maxAttempts;

  if (shouldDeadLetter) {
    const upd = await pool.query(
      `UPDATE public.notification_outbox
       SET status = 'dead_letter',
           attempts = $2,
           locked_until = NULL,
           last_error = $3
       WHERE id = $1
         AND status = 'processing'
         AND locked_until = $4::timestamptz
         AND attempts = $5`,
      [row.id, nextAttempts, safeError, claimLockedUntil, claimAttempts]
    );
    if ((upd.rowCount ?? 0) === 0) {
      logger.warn(`[TelegramOutbox] row=${row.id} stale dead_letter ignored (lease superseded)`);
      return { outcome: "stale_ignored" };
    }
    logger.warn(
      `[TelegramOutbox] row=${row.id} moved to dead_letter after ${nextAttempts} attempt(s): ${safeError}`
    );
    return { outcome: "dead_lettered" };
  }

  const backoffSec = computeBackoffSeconds(nextAttempts);
  const upd = await pool.query(
    `UPDATE public.notification_outbox
     SET status = 'pending',
         attempts = $2,
         locked_until = NULL,
         next_attempt_at = NOW() + make_interval(secs => $3),
         last_error = $4
     WHERE id = $1
       AND status = 'processing'
       AND locked_until = $5::timestamptz
       AND attempts = $6`,
    [row.id, nextAttempts, backoffSec, safeError, claimLockedUntil, claimAttempts]
  );
  if ((upd.rowCount ?? 0) === 0) {
    logger.warn(`[TelegramOutbox] row=${row.id} stale retry ignored (lease superseded)`);
    return { outcome: "stale_ignored" };
  }
  logger.warn(
    `[TelegramOutbox] row=${row.id} scheduled retry #${nextAttempts} in ${backoffSec}s: ${safeError}`
  );
  return { outcome: "retried" };
}

export interface ProcessOutboxOnceOptions {
  pool?: Pool;
  fetchFn?: TelegramFetchFn;
  batchSize?: number;
  configOverride?: ReturnType<typeof getTelegramNotificationConfig>;
  logger?: Pick<Console, "warn" | "error">;
}

export interface ProcessOutboxOnceResult {
  claimed: number;
  sent: number;
  retried: number;
  deadLettered: number;
  staleIgnored: number;
}

export async function processOutboxBatch(
  options: ProcessOutboxOnceOptions = {}
): Promise<ProcessOutboxOnceResult> {
  const cfg = options.configOverride ?? getTelegramNotificationConfig();
  const out: ProcessOutboxOnceResult = {
    claimed: 0,
    sent: 0,
    retried: 0,
    deadLettered: 0,
    staleIgnored: 0,
  };
  if (!cfg.enabled || !cfg.isConfigured) {
    return out;
  }

  const pool = options.pool ?? getDbPool();
  if (!pool) return out;

  const limit = Math.max(1, Math.min(50, options.batchSize ?? 10));
  const logger = options.logger ?? console;

  for (let i = 0; i < limit; i++) {
    const row = await claimNextOutboxRow(pool, cfg.leaseSeconds);
    if (!row) break;
    out.claimed += 1;

    // HTTP delivery executes strictly OUTSIDE any DB transaction
    const text = formatManualPaymentTelegramMessage(row.payload ?? {}, cfg.adminPanelUrl);
    const sendRes = await sendTelegramAdminMessage(
      {
        botToken: cfg.botToken,
        chatId: cfg.adminChatId,
        text,
        timeoutMs: cfg.timeoutMs,
      },
      options.fetchFn
    );

    const completion = await completeOutboxRow(pool, row, sendRes, {
      maxAttempts: cfg.maxAttempts,
      botToken: cfg.botToken,
      logger,
    });
    if (completion.outcome === "sent") out.sent += 1;
    else if (completion.outcome === "retried") out.retried += 1;
    else if (completion.outcome === "dead_lettered") out.deadLettered += 1;
    else out.staleIgnored += 1;
  }

  return out;
}

export class TelegramOutboxWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly options: ProcessOutboxOnceOptions = {}) {}

  /**
   * Triggers a single non-overlapping tick. If another tick is already in flight
   * or the worker is stopping, returns the existing in-flight promise (or null).
   */
  triggerTick(): Promise<void> | null {
    if (this.stopping || this.inFlight) return this.inFlight;
    const cfg = this.options.configOverride ?? getTelegramNotificationConfig();
    if (!cfg.enabled || !cfg.isConfigured) return null;

    this.inFlight = processOutboxBatch(this.options)
      .then(() => undefined)
      .catch((err) => {
        const logger = this.options.logger ?? console;
        logger.error(
          `[TelegramOutbox] worker tick error: ${sanitizeTelegramError(err, cfg.botToken)}`
        );
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  start(): boolean {
    const cfg = this.options.configOverride ?? getTelegramNotificationConfig();
    if (!cfg.enabled || !cfg.isConfigured) {
      return false;
    }
    if (!this.options.pool && !isPgConfigured()) {
      return false;
    }
    if (this.timer) return true;
    this.stopping = false;

    this.timer = setInterval(() => {
      void this.triggerTick();
    }, cfg.pollIntervalMs);
    this.timer.unref?.();

    // Non-blocking initial tick for fast Render Free wake-up recovery
    setImmediate(() => {
      void this.triggerTick();
    });
    return true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
  }
}

export function createGracefulShutdown(deps: {
  stopWorker: () => Promise<void>;
  closeServer: () => Promise<void>;
  closeDb: () => Promise<void>;
  exitFn?: (code: number) => void;
  logger?: Pick<Console, "log" | "error">;
}): (signal: string) => Promise<void> {
  let shutdownPromise: Promise<void> | null = null;

  return (signal: string) => {
    if (shutdownPromise) return shutdownPromise;
    const logger = deps.logger ?? console;
    shutdownPromise = (async () => {
      logger.log(`Received ${signal}; shutting down gracefully...`);
      let exitCode = 0;
      try {
        await deps.stopWorker();
      } catch {
        exitCode = 1;
        logger.error("Error while stopping outbox worker during shutdown.");
      }
      try {
        await deps.closeServer();
      } catch {
        exitCode = 1;
        logger.error("Error while closing HTTP server during shutdown.");
      }
      try {
        await deps.closeDb();
      } catch {
        exitCode = 1;
        logger.error("Error while closing DB pool during shutdown.");
      }
      deps.exitFn?.(exitCode);
    })();
    return shutdownPromise;
  };
}
