import { NextRequest, NextResponse } from 'next/server';
import { adminPool } from '@/lib/db';
import { processOutboxOnce, replayDeadLetter } from '@/lib/callService';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const apiKey = req.headers.get('x-api-key');
  if (!apiKey) {
    return NextResponse.json({ error: 'Missing x-api-key header' }, { status: 401 });
  }

  const wsRes = await adminPool.query(
    'SELECT id FROM workspaces WHERE api_key = $1',
    [apiKey]
  );

  if (wsRes.rowCount === 0) {
    return NextResponse.json({ error: 'Invalid API key' }, { status: 401 });
  }

  const { id } = await context.params;
  const replayed = await replayDeadLetter(wsRes.rows[0].id, id);

  if (!replayed) {
    return NextResponse.json(
      { error: 'Dead-letter item not found for this workspace' },
      { status: 404 }
    );
  }

  await processOutboxOnce().catch((err) => {
    console.error('Outbox delivery after replay failed:', err);
  });

  return NextResponse.json({ ok: true, replayedId: id });
}
