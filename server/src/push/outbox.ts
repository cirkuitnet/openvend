import { sql } from 'kysely';
import type { Database } from '../db/index.js';

/** Something phones hear about. */
export type PushEvent = { saleId: string } | { alertId: string };

/** Before the photos and imports. */
const PRIORITY = 20;

/** Google may be out of reach for hours: the internet at home is down, say. */
const ATTEMPTS = 8;

/**
 * Queue a message for each phone that wants to know. Part of the caller's transaction, so nothing is
 * sent for what is rolled back. One job per phone: a retry then only reaches the one that missed it.
 */
export async function queuePush(db: Database, event: PushEvent): Promise<void> {
  const wants = sql.ref('saleId' in event ? 'sales' : 'problems');
  await sql`
    INSERT INTO job (type, executor, payload, priority, max_attempts)
    SELECT 'push', 'server', jsonb_build_object('deviceId', id) || ${JSON.stringify(event)}::jsonb, ${PRIORITY}, ${ATTEMPTS}
    FROM push_device WHERE ${wants} AND fid IS NOT NULL
  `.execute(db);
}
