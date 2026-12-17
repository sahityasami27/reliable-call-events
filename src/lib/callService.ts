import crypto from 'crypto';
import { adminPool, withWorkspace } from './db';

const MAX_ATTEMPTS = 4;

export function signWebhook(secret: string, timestamp: string, body: string): string {
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

export async function ingestCallEvent(params: {
  workspaceId: string;
  providerCallId: string;
  durationSeconds: number;
  occurredAt: string;
  rawPayload: unknown;
}) {
  return withWorkspace(params.workspaceId, async (client) => {
    // 1. Insert call event exactly once
    const inserted = await client.query(
      `INSERT INTO call_events (workspace_id, provider_call_id, duration_seconds, occurred_at, raw_payload)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider_call_id) DO NOTHING
       RETURNING id`,
      [
        params.workspaceId,
        params.providerCallId,
        params.durationSeconds,
        params.occurredAt,
        params.rawPayload,
      ]
    );

    if (inserted.rowCount === 0) {
      return { deduplicated: true };
    }

    const callEventId = inserted.rows[0].id;

    // 2. Increment usage for the month the call actually occurred (handles late/out-of-order calls)
    await client.query(
      `INSERT INTO workspace_usage (workspace_id, billing_month, call_count, total_seconds)
       VALUES ($1, date_trunc('month', $2::timestamptz)::date, 1, $3)
       ON CONFLICT (workspace_id, billing_month)
       DO UPDATE SET
         call_count = workspace_usage.call_count + 1,
         total_seconds = workspace_usage.total_seconds + EXCLUDED.total_seconds`,
      [params.workspaceId, params.occurredAt, params.durationSeconds]
    );

    // 3. Queue the outbound webhook atomically inside the same transaction
    const payload = {
      event: 'call.completed',
      call_id: params.providerCallId,
      duration_seconds: params.durationSeconds,
      occurred_at: params.occurredAt,
    };

    await client.query(
      `INSERT INTO webhook_outbox (workspace_id, call_event_id, payload)
       VALUES ($1, $2, $3)`,
      [params.workspaceId, callEventId, JSON.stringify(payload)]
    );

    return { deduplicated: false, callEventId };
  });
}

export async function processOutboxOnce() {
  const client = await adminPool.connect();
  let processed = 0;

  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT o.id, o.payload, o.attempt_count, w.webhook_url, w.webhook_secret
       FROM webhook_outbox o
       JOIN workspaces w ON w.id = o.workspace_id
       WHERE o.status = 'pending' AND o.next_attempt_at <= NOW()
       ORDER BY o.next_attempt_at ASC
       LIMIT 10
       FOR UPDATE OF o SKIP LOCKED`
    );

    for (const job of rows) {
      processed++;
      const body = JSON.stringify(job.payload);
      const ts = Math.floor(Date.now() / 1000).toString();
      const signature = signWebhook(job.webhook_secret, ts, body);

      try {
        const res = await fetch(job.webhook_url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Webhook-Signature': signature,
          },
          body,
          signal: AbortSignal.timeout(3000),
        });

        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        await client.query(
          `UPDATE webhook_outbox SET status = 'delivered', last_error = NULL WHERE id = $1`,
          [job.id]
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        const attempts = job.attempt_count + 1;

        if (attempts >= MAX_ATTEMPTS) {
          await client.query(
            `UPDATE webhook_outbox
             SET status = 'dead_letter', attempt_count = $1, last_error = $2
             WHERE id = $3`,
            [attempts, message, job.id]
          );
        } else {
          // Exponential backoff: 4s, 8s, 16s...
          const backoffSeconds = Math.pow(2, attempts) * 2;
          await client.query(
            `UPDATE webhook_outbox
             SET attempt_count = $1,
                 next_attempt_at = NOW() + ($2 || ' seconds')::interval,
                 last_error = $3
             WHERE id = $4`,
            [attempts, backoffSeconds, message, job.id]
          );
        }
      }
    }

    await client.query('COMMIT');
    return { processed };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function replayDeadLetter(workspaceId: string, outboxId: string) {
  return withWorkspace(workspaceId, async (client) => {
    const res = await client.query(
      `UPDATE webhook_outbox
       SET status = 'pending', attempt_count = 0, next_attempt_at = NOW(), last_error = NULL
       WHERE id = $1 AND status = 'dead_letter'
       RETURNING id`,
      [outboxId]
    );
    return res.rowCount === 1;
  });
}
