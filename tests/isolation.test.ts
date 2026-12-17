import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminPool, appPool, withWorkspace } from '../src/lib/db';
import { ingestCallEvent, replayDeadLetter } from '../src/lib/callService';

const WORKSPACE_A = '11111111-1111-1111-1111-111111111111';
const WORKSPACE_B = '22222222-2222-2222-2222-222222222222';

const TEST_RUN = Date.now();
const CALL_A_ID = `test-call-a-${TEST_RUN}`;
const CALL_B_ID = `test-call-b-${TEST_RUN}`;

let callAEventId: string;
let callBEventId: string;
let outboxBId: string;

describe('PostgreSQL RLS tenant isolation (Workspace A vs. Workspace B)', () => {
  beforeAll(async () => {
    // Seed one call event, usage row, and outbox row for each workspace
    const resA = await ingestCallEvent({
      workspaceId: WORKSPACE_A,
      providerCallId: CALL_A_ID,
      durationSeconds: 120,
      occurredAt: '2026-12-01T10:00:00.000Z',
      rawPayload: { call_id: CALL_A_ID, workspace_id: WORKSPACE_A },
    });

    const resB = await ingestCallEvent({
      workspaceId: WORKSPACE_B,
      providerCallId: CALL_B_ID,
      durationSeconds: 300,
      occurredAt: '2026-12-01T11:00:00.000Z',
      rawPayload: { call_id: CALL_B_ID, workspace_id: WORKSPACE_B },
    });

    callAEventId = resA.callEventId as string;
    callBEventId = resB.callEventId as string;

    // Mark Workspace B's outbox row as dead_letter so we can test cross-tenant replay blocking
    const outboxRes = await adminPool.query(
      `UPDATE webhook_outbox
       SET status = 'dead_letter'
       WHERE call_event_id = $1
       RETURNING id`,
      [callBEventId]
    );
    outboxBId = outboxRes.rows[0].id;
  });

  afterAll(async () => {
    // Clean up test rows via adminPool (app_user intentionally has no DELETE permission)
    await adminPool.query(`DELETE FROM webhook_outbox WHERE call_event_id IN ($1, $2)`, [
      callAEventId,
      callBEventId,
    ]);
    await adminPool.query(`DELETE FROM call_events WHERE id IN ($1, $2)`, [
      callAEventId,
      callBEventId,
    ]);
    await adminPool.query(
      `UPDATE workspace_usage
       SET call_count = GREATEST(call_count - 1, 0),
           total_seconds = GREATEST(total_seconds - 120, 0)
       WHERE workspace_id = $1 AND billing_month = '2026-12-01'`,
      [WORKSPACE_A]
    );
    await adminPool.query(
      `UPDATE workspace_usage
       SET call_count = GREATEST(call_count - 1, 0),
           total_seconds = GREATEST(total_seconds - 300, 0)
       WHERE workspace_id = $1 AND billing_month = '2026-12-01'`,
      [WORKSPACE_B]
    );
    await adminPool.query(
      `DELETE FROM workspace_usage WHERE call_count = 0 AND total_seconds = 0 AND billing_month = '2026-12-01'`
    );

    await adminPool.end();
    await appPool.end();
  });

  it('prevents Workspace A from reading Workspace B rows even with unfiltered SELECTs', async () => {
    await withWorkspace(WORKSPACE_A, async (client) => {
      const calls = await client.query(`SELECT id, workspace_id, provider_call_id FROM call_events`);
      const usage = await client.query(`SELECT workspace_id, billing_month FROM workspace_usage`);
      const outbox = await client.query(`SELECT id, workspace_id, call_event_id FROM webhook_outbox`);

      // Workspace A can see its own seeded call
      expect(calls.rows.some((r) => r.provider_call_id === CALL_A_ID)).toBe(true);

      // Workspace A sees zero rows belonging to Workspace B across all 3 tables
      expect(calls.rows.every((r) => r.workspace_id === WORKSPACE_A)).toBe(true);
      expect(calls.rows.some((r) => r.provider_call_id === CALL_B_ID)).toBe(false);

      expect(usage.rows.every((r) => r.workspace_id === WORKSPACE_A)).toBe(true);
      expect(usage.rows.some((r) => r.workspace_id === WORKSPACE_B)).toBe(false);

      expect(outbox.rows.every((r) => r.workspace_id === WORKSPACE_A)).toBe(true);
      expect(outbox.rows.some((r) => r.id === outboxBId)).toBe(false);
    });
  });

  it('blocks Workspace A from reading Workspace B call even when querying by exact ID', async () => {
    await withWorkspace(WORKSPACE_A, async (client) => {
      const res = await client.query(`SELECT * FROM call_events WHERE id = $1`, [callBEventId]);
      expect(res.rowCount).toBe(0);
    });
  });

  it('fails closed (returns 0 rows) when no workspace context is set', async () => {
    const client = await appPool.connect();
    try {
      const calls = await client.query(`SELECT * FROM call_events`);
      const usage = await client.query(`SELECT * FROM workspace_usage`);
      const outbox = await client.query(`SELECT * FROM webhook_outbox`);

      expect(calls.rowCount).toBe(0);
      expect(usage.rowCount).toBe(0);
      expect(outbox.rowCount).toBe(0);
    } finally {
      client.release();
    }
  });

  it('prevents Workspace A from replaying Workspace B dead-letter webhook', async () => {
    const replayed = await replayDeadLetter(WORKSPACE_A, outboxBId);
    expect(replayed).toBe(false);

    // Confirm Workspace B's outbox row remained untouched in dead_letter
    const check = await adminPool.query(`SELECT status FROM webhook_outbox WHERE id = $1`, [outboxBId]);
    expect(check.rows[0].status).toBe('dead_letter');
  });
});
