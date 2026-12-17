import { NextRequest, NextResponse } from 'next/server';
import { adminPool, withWorkspace } from '@/lib/db';

export async function GET(req: NextRequest) {
  try {
    const apiKey = req.headers.get('x-api-key');
    if (!apiKey) {
      return NextResponse.json({ error: 'Missing x-api-key header' }, { status: 401 });
    }

    const wsRes = await adminPool.query(
      'SELECT id, name FROM workspaces WHERE api_key = $1',
      [apiKey]
    );

    if (wsRes.rowCount === 0) {
      return NextResponse.json({ error: 'Invalid API key' }, { status: 401 });
    }

    const workspace = wsRes.rows[0];

    const data = await withWorkspace(workspace.id, async (client) => {
      const usage = await client.query(
        `SELECT billing_month, call_count, total_seconds
         FROM workspace_usage
         ORDER BY billing_month DESC`
      );

      const calls = await client.query(
        `SELECT id, provider_call_id, duration_seconds, occurred_at, received_at
         FROM call_events
         ORDER BY occurred_at DESC
         LIMIT 50`
      );

      const outbox = await client.query(
        `SELECT id, call_event_id, status, attempt_count, next_attempt_at, last_error, payload, created_at
         FROM webhook_outbox
         ORDER BY created_at DESC
         LIMIT 50`
      );

      return {
        workspace,
        usage: usage.rows,
        calls: calls.rows,
        outbox: outbox.rows,
      };
    });

    return NextResponse.json(data);
  } catch (err) {
    console.error('Workspace fetch error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
