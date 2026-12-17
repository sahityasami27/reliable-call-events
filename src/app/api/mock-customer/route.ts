import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminPool } from '@/lib/db';

interface ReceivedWebhook {
  receivedAt: string;
  callId: string;
  workspaceName: string;
  signatureValid: boolean;
  payload: unknown;
}

// Stored on globalThis so Next.js dev hot-reloads preserve demo state
const globalForMock = globalThis as unknown as {
  mockSimulateFailure?: boolean;
  mockReceivedLog?: ReceivedWebhook[];
};

const getFailState = () => globalForMock.mockSimulateFailure ?? false;
const getLog = () => {
  if (!globalForMock.mockReceivedLog) globalForMock.mockReceivedLog = [];
  return globalForMock.mockReceivedLog;
};

export async function GET() {
  return NextResponse.json({
    simulateFailure: getFailState(),
    received: getLog(),
  });
}

export async function PATCH(req: NextRequest) {
  const { fail } = await req.json();
  globalForMock.mockSimulateFailure = Boolean(fail);
  return NextResponse.json({ simulateFailure: getFailState() });
}

export async function POST(req: NextRequest) {
  if (getFailState()) {
    return NextResponse.json({ error: 'Simulated customer outage (HTTP 500)' }, { status: 500 });
  }

  const rawBody = await req.text();
  const sigHeader = req.headers.get('x-webhook-signature') ?? '';
  const parts = Object.fromEntries(
    sigHeader.split(',').map((pair) => {
      const [key, value] = pair.split('=');
      return [key?.trim(), value?.trim()];
    })
  );

  if (!parts.t || !parts.v1) {
    return NextResponse.json({ error: 'Missing X-Webhook-Signature components' }, { status: 401 });
  }

  // Reject stale timestamps (> 5 minutes) to prevent replay attacks
  const ts = Number(parts.t);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Number.isNaN(ts) || Math.abs(nowSec - ts) > 300) {
    return NextResponse.json({ error: 'Webhook timestamp outside tolerance window' }, { status: 401 });
  }

  const { rows: workspaces } = await adminPool.query(
    'SELECT name, webhook_secret FROM workspaces'
  );

  const matched = workspaces.find((ws) => {
    const expectedHex = crypto
      .createHmac('sha256', ws.webhook_secret)
      .update(`${parts.t}.${rawBody}`)
      .digest('hex');

    const a = Buffer.from(expectedHex, 'utf8');
    const b = Buffer.from(parts.v1, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });

  if (!matched) {
    return NextResponse.json({ error: 'Invalid HMAC signature' }, { status: 401 });
  }

  const payload = JSON.parse(rawBody);
  const log = getLog();
  log.unshift({
    receivedAt: new Date().toISOString(),
    callId: payload.call_id,
    workspaceName: matched.name,
    signatureValid: true,
    payload,
  });
  if (log.length > 25) log.pop();

  return NextResponse.json({ received: true, verifiedFor: matched.name });
}
