import { NextResponse } from 'next/server';
import { processOutboxOnce } from '@/lib/callService';

export async function POST() {
  try {
    const result = await processOutboxOnce();
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error('Outbox worker error:', err);
    return NextResponse.json({ error: 'Worker failed' }, { status: 500 });
  }
}
