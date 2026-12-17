import { NextRequest, NextResponse } from 'next/server';
import { adminPool } from '@/lib/db';
import { ingestCallEvent, processOutboxOnce } from '@/lib/callService';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { workspace_id, call_id, duration_seconds, occurred_at } = body;

    if (
      typeof workspace_id !== 'string' ||
      typeof call_id !== 'string' ||
      typeof duration_seconds !== 'number' ||
      duration_seconds < 0 ||
      typeof occurred_at !== 'string' ||
      Number.isNaN(Date.parse(occurred_at))
    ) {
      return NextResponse.json(
        { error: 'Invalid payload. Required: workspace_id, call_id, duration_seconds (>= 0), occurred_at (ISO date).' },
        { status: 400 }
      );
    }

    const ws = await adminPool.query('SELECT id FROM workspaces WHERE id = $1', [workspace_id]);
    if (ws.rowCount === 0) {
      return NextResponse.json({ error: 'Unknown workspace_id' }, { status: 404 });
    }

    const result = await ingestCallEvent({
      workspaceId: workspace_id,
      providerCallId: call_id,
      durationSeconds: duration_seconds,
      occurredAt: occurred_at,
      rawPayload: body,
    });

    // Best-effort immediate delivery pass so happy-path webhooks arrive right away
    await processOutboxOnce().catch((err) => {
      console.error('Immediate outbox delivery failed:', err);
    });

    return NextResponse.json({ ok: true, ...result }, { status: 200 });
  } catch (err) {
    console.error('Ingestion error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
