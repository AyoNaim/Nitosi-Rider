import crypto from 'node:crypto';
import { getDb, parseJsonColumn, withTransaction } from '../db/client';
import { logObservedError } from '../middleware/errorHandler';

let schedulerTimer: ReturnType<typeof setInterval> | null = null;

export async function enqueueBackgroundJob(
  jobType: string,
  payload: Record<string, unknown>,
  runAt: Date = new Date(),
): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO background_jobs (id, job_type, payload_json, status, attempts, run_at, created_at, updated_at)
     VALUES ($1, $2, $3::jsonb, 'PENDING', 0, $4, $5, $6)`,
    [crypto.randomUUID(), jobType, JSON.stringify(payload), runAt.toISOString(), now, now],
  );
}

export async function createNotificationSafe(params: {
  userId: string;
  title: string;
  message: string;
  category: 'ENQUIRY' | 'ORDER' | 'SYSTEM';
}): Promise<void> {
  try {
    const db = getDb();
    await db.execute(
      'INSERT INTO notifications (id, user_id, title, message, category, is_read, created_at) VALUES ($1, $2, $3, $4, $5, FALSE, $6)',
      [crypto.randomUUID(), params.userId, params.title, params.message, params.category, new Date().toISOString()],
    );
  } catch (err) {
    logObservedError('notification_dispatch', err);
  }
}

export async function expireOverdueEnquiries(): Promise<number> {
  const nowIso = new Date().toISOString();
  const overdue = await withTransaction(async (tx) => {
    const res = await tx.query<{
      id: string;
      reference_code: string;
      customer_id: string;
      business_name: string;
    }>(
      `SELECT e.id, e.reference_code, e.customer_id, b.name AS business_name
       FROM availability_enquiries e
       JOIN businesses b ON b.id = e.business_id
       WHERE e.status IN ('PENDING', 'RESPONDED') AND e.expires_at <= $1`,
      [nowIso],
    );

    if (res.rows.length === 0) return [];

    for (const row of res.rows) {
      await tx.execute("UPDATE availability_enquiries SET status = 'EXPIRED', updated_at = $1 WHERE id = $2", [
        nowIso,
        row.id,
      ]);
    }
    return res.rows;
  });

  for (const row of overdue) {
    await createNotificationSafe({
      userId: row.customer_id,
      title: `Enquiry ${row.reference_code} expired`,
      message: `${row.business_name} did not confirm within the response window. You may submit a fresh enquiry to another verified pharmacy.`,
      category: 'ENQUIRY',
    });
  }
  return overdue.length;
}

export async function runPendingBackgroundJobs(): Promise<{
  processed: number;
  expiredCount: number;
  expiredOffers: number;
  wavesAdvanced: number;
}> {
  const expiredCount = await expireOverdueEnquiries();
  const { processExpiredDispatchOffers } = await import('./dispatchService');
  const { purgeExpiredLocationHistory } = await import('./locationService');
  const dispatchResult = await processExpiredDispatchOffers().catch((err) => {
    logObservedError('dispatch_offer_expiry_tick', err);
    return { expiredOffers: 0, wavesAdvanced: 0 };
  });
  await purgeExpiredLocationHistory().catch((err) => {
    logObservedError('location_history_purge', err);
    return 0;
  });

  const db = getDb();
  const nowIso = new Date().toISOString();

  const jobsRes = await db.query<{
    id: string;
    job_type: string;
    payload_json: unknown;
    attempts: number;
  }>(
    `SELECT id, job_type, payload_json, attempts
     FROM background_jobs
     WHERE status = 'PENDING' AND run_at <= $1
     ORDER BY run_at ASC
     LIMIT 25`,
    [nowIso],
  );

  let processed = 0;
  for (const job of jobsRes.rows) {
    try {
      const claimRes = await db.execute(
        "UPDATE background_jobs SET status = 'RUNNING', attempts = attempts + 1, updated_at = $1 WHERE id = $2 AND status = 'PENDING'",
        [nowIso, job.id],
      );
      if (claimRes.rowCount === 0) continue;

      const payload = parseJsonColumn<Record<string, unknown>>(job.payload_json, {});
      if (job.job_type === 'DISPATCH_NOTIFICATION' && typeof payload.userId === 'string') {
        await createNotificationSafe({
          userId: payload.userId,
          title: String(payload.title || 'Nítòsí Update'),
          message: String(payload.message || ''),
          category: (payload.category as 'ENQUIRY' | 'ORDER' | 'SYSTEM') || 'SYSTEM',
        });
      }
      await db.execute("UPDATE background_jobs SET status = 'COMPLETED', updated_at = $1 WHERE id = $2", [
        nowIso,
        job.id,
      ]);
      processed += 1;
    } catch (err) {
      const nextStatus = Number(job.attempts) + 1 >= 3 ? 'FAILED' : 'PENDING';
      await db.execute(
        'UPDATE background_jobs SET status = $1, last_error = $2, updated_at = $3 WHERE id = $4',
        [nextStatus, err instanceof Error ? err.message : String(err), nowIso, job.id],
      );
      logObservedError(`background_job:${job.job_type}`, err);
    }
  }

  return {
    processed,
    expiredCount,
    expiredOffers: dispatchResult.expiredOffers,
    wavesAdvanced: dispatchResult.wavesAdvanced,
  };
}

let lastOpportunisticTickAtMs = 0;
let inFlightOpportunisticTick: Promise<void> | null = null;

/**
 * Throttled opportunistic background sweep for serverless environments (e.g., Vercel)
 * where persistent `setInterval` schedulers do not exist. Deduplicates concurrent ticks.
 */
export async function runPendingBackgroundJobsThrottled(minIntervalMs = 4_000): Promise<void> {
  const now = Date.now();
  if (now - lastOpportunisticTickAtMs < minIntervalMs) {
    return;
  }
  if (inFlightOpportunisticTick) {
    await inFlightOpportunisticTick;
    return;
  }
  lastOpportunisticTickAtMs = now;
  inFlightOpportunisticTick = runPendingBackgroundJobs()
    .then(() => {})
    .catch((err) => {
      logObservedError('serverless_opportunistic_tick', err);
    })
    .finally(() => {
      inFlightOpportunisticTick = null;
    });
  await inFlightOpportunisticTick;
}

export function startBackgroundScheduler(): void {
  if (schedulerTimer) return;
  runPendingBackgroundJobs().catch((err) => {
    logObservedError('scheduler_initial_tick', err);
  });
  schedulerTimer = setInterval(() => {
    runPendingBackgroundJobs().catch((err) => {
      logObservedError('scheduler_tick', err);
    });
  }, 5_000);
}

export function stopBackgroundScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
