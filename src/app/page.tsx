'use client';

import { useCallback, useEffect, useState } from 'react';

type WorkspaceKey = 'a' | 'b';

const WORKSPACES: Record<
  WorkspaceKey,
  { id: string; name: string; apiKey: string }
> = {
  a: {
    id: '11111111-1111-1111-1111-111111111111',
    name: 'Workspace A',
    apiKey: 'key_workspace_a',
  },
  b: {
    id: '22222222-2222-2222-2222-222222222222',
    name: 'Workspace B',
    apiKey: 'key_workspace_b',
  },
};

interface UsageRow {
  billing_month: string;
  call_count: number;
  total_seconds: string;
}

interface CallRow {
  id: string;
  provider_call_id: string;
  duration_seconds: number;
  occurred_at: string;
  received_at: string;
}

interface OutboxRow {
  id: string;
  call_event_id: string;
  status: 'pending' | 'delivered' | 'dead_letter';
  attempt_count: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
}

interface ReceivedWebhook {
  receivedAt: string;
  callId: string;
  workspaceName: string;
  signatureValid: boolean;
}

interface WorkspaceData {
  workspace: { id: string; name: string };
  usage: UsageRow[];
  calls: CallRow[];
  outbox: OutboxRow[];
}

export default function DashboardPage() {
  const [activeKey, setActiveKey] = useState<WorkspaceKey>('a');
  const [data, setData] = useState<WorkspaceData | null>(null);
  const [simulateFailure, setSimulateFailure] = useState(false);
  const [receivedLog, setReceivedLog] = useState<ReceivedWebhook[]>([]);
  const [lastCallId, setLastCallId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string>('Ready');
  const [busy, setBusy] = useState(false);

  const activeWs = WORKSPACES[activeKey];

  const refresh = useCallback(async (wsKey: WorkspaceKey = activeKey) => {
    const ws = WORKSPACES[wsKey];
    try {
      const [wsRes, mockRes] = await Promise.all([
        fetch('/api/workspace', { headers: { 'x-api-key': ws.apiKey } }),
        fetch('/api/mock-customer'),
      ]);

      if (wsRes.ok) {
        setData(await wsRes.json());
      } else {
        const err = await wsRes.json().catch(() => ({}));
        setStatusMsg(`Workspace load error: ${err.error ?? wsRes.status}`);
      }

      if (mockRes.ok) {
        const mockData = await mockRes.json();
        setSimulateFailure(Boolean(mockData.simulateFailure));
        setReceivedLog(mockData.received ?? []);
      }
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to refresh');
    }
  }, [activeKey]);

  useEffect(() => {
    refresh(activeKey);
  }, [activeKey, refresh]);

  const sendEvent = async (kind: 'new' | 'duplicate' | 'late') => {
    if (kind === 'duplicate' && !lastCallId) {
      setStatusMsg('Send a new call first before sending a duplicate.');
      return;
    }

    setBusy(true);
    try {
      const callId =
        kind === 'duplicate' && lastCallId
          ? lastCallId
          : `call-${kind}-${Date.now()}`;

      // Late event is dated 1 month earlier so you can see billing_month bucketing
      const occurredAt =
        kind === 'late'
          ? new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString()
          : new Date().toISOString();

      const res = await fetch('/api/webhooks/provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspace_id: activeWs.id,
          call_id: callId,
          duration_seconds: kind === 'late' ? 180 : 90,
          occurred_at: occurredAt,
        }),
      });

      const body = await res.json();
      if (!res.ok) {
        setStatusMsg(`Error: ${body.error ?? res.status}`);
        return;
      }

      if (kind !== 'duplicate') setLastCallId(callId);

      setStatusMsg(
        body.deduplicated
          ? `Duplicate ignored for ${callId} (usage unchanged, no new webhook).`
          : `Stored ${callId} for ${activeWs.name} (${kind}).`
      );
      await refresh(activeKey);
    } finally {
      setBusy(false);
    }
  };

  const toggleOutage = async () => {
    setBusy(true);
    try {
      const next = !simulateFailure;
      const res = await fetch('/api/mock-customer', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fail: next }),
      });
      const body = await res.json();
      setSimulateFailure(Boolean(body.simulateFailure));
      setStatusMsg(
        body.simulateFailure
          ? 'Mock customer endpoint is now returning HTTP 500.'
          : 'Mock customer endpoint recovered (HTTP 200).'
      );
    } finally {
      setBusy(false);
    }
  };

  const runWorker = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/outbox/process', { method: 'POST' });
      const body = await res.json();
      setStatusMsg(`Outbox worker processed ${body.processed ?? 0} due job(s).`);
      await refresh(activeKey);
    } finally {
      setBusy(false);
    }
  };

  const replayJob = async (outboxId: string) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/outbox/${outboxId}/replay`, {
        method: 'POST',
        headers: { 'x-api-key': activeWs.apiKey },
      });
      const body = await res.json();
      if (!res.ok) {
        setStatusMsg(`Replay failed: ${body.error ?? res.status}`);
      } else {
        setStatusMsg(`Replayed dead-letter job ${outboxId.slice(0, 8)}…`);
      }
      await refresh(activeKey);
    } finally {
      setBusy(false);
    }
  };

  const badgeClass = (status: OutboxRow['status']) => {
    if (status === 'delivered') return 'bg-emerald-100 text-emerald-800';
    if (status === 'dead_letter') return 'bg-red-100 text-red-800';
    return 'bg-amber-100 text-amber-800';
  };

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-6 text-slate-900">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold">Reliable Call Events</h1>
          <p className="text-sm text-slate-600">
            Idempotent ingestion, out-of-order usage bucketing, signed outbox delivery, DLQ replay &amp; RLS tenant isolation
          </p>
        </div>

        <div className="flex items-center gap-2">
          {(['a', 'b'] as WorkspaceKey[]).map((key) => (
            <button
              key={key}
              onClick={() => setActiveKey(key)}
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                activeKey === key
                  ? 'bg-slate-900 text-white'
                  : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {WORKSPACES[key].name}
            </button>
          ))}
        </div>
      </header>

      {/* Action Toolbar */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <button
            disabled={busy}
            onClick={() => sendEvent('new')}
            className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            Send New Call (90s)
          </button>
          <button
            disabled={busy || !lastCallId}
            onClick={() => sendEvent('duplicate')}
            className="rounded-md bg-slate-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            Resend Duplicate
          </button>
          <button
            disabled={busy}
            onClick={() => sendEvent('late')}
            className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            Send Late Call (Last Month, 180s)
          </button>

          <div className="mx-1 h-6 w-px bg-slate-200" />

          <button
            disabled={busy}
            onClick={toggleOutage}
            className={`rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50 ${
              simulateFailure
                ? 'bg-red-600 hover:bg-red-700'
                : 'bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            Customer Endpoint: {simulateFailure ? 'FAILING (500)' : 'HEALTHY (200)'}
          </button>
          <button
            disabled={busy}
            onClick={runWorker}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          >
            Run Outbox Worker
          </button>
          <button
            disabled={busy}
            onClick={() => refresh(activeKey)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          >
            Refresh
          </button>
        </div>

        <p className="mt-3 text-xs text-slate-600">
          <span className="font-semibold">Status:</span> {statusMsg}
        </p>
      </section>

      {/* Usage & Calls */}
      <section className="grid gap-6 md:grid-cols-2">
        <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-base font-semibold">
            Monthly Usage — {activeWs.name}
          </h2>
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-500">
                <th className="py-1.5">Billing Month</th>
                <th className="py-1.5">Calls</th>
                <th className="py-1.5">Total Seconds</th>
              </tr>
            </thead>
            <tbody>
              {data?.usage.length ? (
                data.usage.map((row) => (
                  <tr key={row.billing_month} className="border-b border-slate-100">
                    <td className="py-1.5 font-mono text-xs">{row.billing_month.slice(0, 10)}</td>
                    <td className="py-1.5">{row.call_count}</td>
                    <td className="py-1.5">{row.total_seconds}s</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={3} className="py-3 text-xs text-slate-500">
                    No usage recorded yet for {activeWs.name}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-base font-semibold">
            Recent Call Events — {activeWs.name}
          </h2>
          <div className="max-h-56 overflow-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-xs text-slate-500">
                  <th className="py-1.5">Call ID</th>
                  <th className="py-1.5">Duration</th>
                  <th className="py-1.5">Occurred At</th>
                </tr>
              </thead>
              <tbody>
                {data?.calls.length ? (
                  data.calls.map((c) => (
                    <tr key={c.id} className="border-b border-slate-100">
                      <td className="py-1.5 font-mono text-xs">{c.provider_call_id}</td>
                      <td className="py-1.5">{c.duration_seconds}s</td>
                      <td className="py-1.5 text-xs text-slate-600">
                        {new Date(c.occurred_at).toLocaleString()}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={3} className="py-3 text-xs text-slate-500">
                      No calls stored yet for {activeWs.name}.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Outbox & DLQ */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="mb-3 text-base font-semibold">
          Webhook Outbox &amp; Dead-Letter Queue — {activeWs.name}
        </h2>
        <div className="overflow-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-500">
                <th className="py-1.5">Job ID</th>
                <th className="py-1.5">Status</th>
                <th className="py-1.5">Attempts</th>
                <th className="py-1.5">Next Attempt</th>
                <th className="py-1.5">Last Error</th>
                <th className="py-1.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {data?.outbox.length ? (
                data.outbox.map((job) => (
                  <tr key={job.id} className="border-b border-slate-100">
                    <td className="py-1.5 font-mono text-xs">{job.id.slice(0, 8)}…</td>
                    <td className="py-1.5">
                      <span className={`rounded px-2 py-0.5 text-xs font-medium ${badgeClass(job.status)}`}>
                        {job.status}
                      </span>
                    </td>
                    <td className="py-1.5">{job.attempt_count}</td>
                    <td className="py-1.5 text-xs text-slate-600">
                      {new Date(job.next_attempt_at).toLocaleTimeString()}
                    </td>
                    <td className="py-1.5 text-xs text-red-600">{job.last_error ?? '—'}</td>
                    <td className="py-1.5 text-right">
                      {job.status === 'dead_letter' ? (
                        <button
                          disabled={busy}
                          onClick={() => replayJob(job.id)}
                          className="rounded bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                        >
                          Replay
                        </button>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      )}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={6} className="py-3 text-xs text-slate-500">
                    No outbound webhooks queued for {activeWs.name}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Mock Customer Receiver Log */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="mb-3 text-base font-semibold">
          Mock Customer Receiver Log (HMAC-SHA256 Verified)
        </h2>
        <div className="max-h-48 overflow-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-500">
                <th className="py-1.5">Received At</th>
                <th className="py-1.5">Workspace</th>
                <th className="py-1.5">Call ID</th>
                <th className="py-1.5">Signature</th>
              </tr>
            </thead>
            <tbody>
              {receivedLog.length ? (
                receivedLog.map((item, idx) => (
                  <tr key={`${item.callId}-${idx}`} className="border-b border-slate-100">
                    <td className="py-1.5 text-xs text-slate-600">
                      {new Date(item.receivedAt).toLocaleTimeString()}
                    </td>
                    <td className="py-1.5">{item.workspaceName}</td>
                    <td className="py-1.5 font-mono text-xs">{item.callId}</td>
                    <td className="py-1.5 text-xs font-medium text-emerald-700">
                      {item.signatureValid ? 'Valid' : 'Invalid'}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={4} className="py-3 text-xs text-slate-500">
                    No webhooks received yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
