# Reliable Call Events

A small **Next.js (App Router) + TypeScript + PostgreSQL** service that receives `call.completed` webhooks from a phone-call provider, stores each call exactly once, tracks monthly usage per customer workspace (even when events arrive late or out of order), and forwards HMAC-SHA256-signed webhooks with retries, exponential backoff, a dead-letter queue (DLQ), and manual replay.

Tenant isolation between **Workspace A** and **Workspace B** is enforced at the database layer using **PostgreSQL Row-Level Security (RLS)** and verified by an automated Vitest suite.

---

## Architecture & Key Design Choices

* **Exactly-once ingestion:** `call_events.provider_call_id` has a `UNIQUE` constraint. Ingestion runs `INSERT ... ON CONFLICT (provider_call_id) DO NOTHING RETURNING id` inside a transaction—duplicate webhooks return `200 OK` without incrementing usage or queuing a second outbound webhook.
* **Late & out-of-order events:** Usage is aggregated into `workspace_usage` using `date_trunc('month', occurred_at)` rather than arrival time (`received_at`). A call from last month that arrives today updates last month's row.
* **Transactional Outbox Pattern:** Call storage, usage updates, and outbound webhook queuing (`webhook_outbox`) happen inside a **single PostgreSQL transaction**. No Redis or external message broker is required.
* **Signed outbound delivery, backoff & DLQ:**
  * Outbound payloads are signed with **HMAC-SHA256** (`X-Webhook-Signature: t=<timestamp>,v1=<hex>`).
  * Delivery uses `FOR UPDATE OF o SKIP LOCKED` so concurrent workers don't double-deliver.
  * Failed deliveries retry with exponential backoff (`4s`, `8s`, `16s`) up to **4 attempts**, then transition to `dead_letter`.
  * Dead-letter items can be manually replayed via `POST /api/outbox/[id]/replay` (or the **Replay** button in the dashboard).
* **Two-layer tenant isolation (RLS):**
  * Tenant-scoped queries connect via a restricted, non-superuser role (`app_user`) with `FORCE ROW LEVEL SECURITY` enabled on `call_events`, `workspace_usage`, and `webhook_outbox`.
  * `withWorkspace(workspaceId, fn)` sets `app.current_workspace_id` using `set_config(..., $1, true)` (transaction-local), so connection pooling cannot leak context between requests.
  * If no workspace context is set, RLS fails closed and returns `0` rows.

---

## Project Structure

```text
reliable-call-events/
├── sql/
│   └── schema.sql                         # Tables, app_user role, RLS policies, Workspace A/B seed data
├── src/
│   ├── lib/
│   │   ├── db.ts                          # adminPool, appPool, and withWorkspace() RLS wrapper
│   │   └── callService.ts                 # Ingestion, HMAC signing, outbox worker, DLQ replay
│   └── app/
│       ├── page.tsx                       # Interactive demo dashboard
│       └── api/
│           ├── webhooks/provider/route.ts # POST: ingest call.completed webhooks
│           ├── mock-customer/route.ts     # GET/PATCH/POST: local customer receiver & HMAC verifier
│           ├── workspace/route.ts         # GET: tenant-isolated usage, calls, and outbox (x-api-key)
│           ├── outbox/process/route.ts    # POST: run one pass of the outbox worker
│           └── outbox/[id]/replay/route.ts# POST: replay a dead-letter webhook for the tenant
├── tests/
│   └── isolation.test.ts                  # Vitest suite proving Workspace A vs. B RLS isolation
├── docker-compose.yml                     # Optional local Postgres 16 setup
└── .env                                   # Local credentials (excluded from Git)
```

---

## Setup & Running Locally

### 1. Install dependencies
```bash
npm install
```

### 2. Set up PostgreSQL
You can use a free hosted **Neon** database (recommended if Docker isn't installed) or local PostgreSQL.

1. Run `sql/schema.sql` against your database.
   * **Neon note:** Replace `'app_password'` in `CREATE ROLE app_user` with a strong password (using uppercase, lowercase, numbers, and a URL-safe symbol such as `!` or `_`).
2. Create a `.env` file in the project root:

```env
ADMIN_DATABASE_URL=postgresql://<admin_user>:<admin_password>@<host>/<db>?sslmode=require
APP_DATABASE_URL=postgresql://app_user:<app_user_password>@<host>/<db>?sslmode=require
```
*(If using local Postgres on `localhost`, omit `?sslmode=require`.)*

### 3. Start the app
```bash
npm run dev
```
Open `http://localhost:3000`.

---

## Running the Tenant Isolation Test

`tests/isolation.test.ts` connects directly to PostgreSQL to prove that Workspace A cannot read Workspace B's rows across `call_events`, `workspace_usage`, and `webhook_outbox`—even with unfiltered `SELECT`s or exact UUID lookups—and cannot replay Workspace B's dead-letter jobs.

```bash
node --env-file=.env ./node_modules/vitest/vitest.mjs run tests/isolation.test.ts
```

---

## API Overview

| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `POST` | `/api/webhooks/provider` | Ingest a `call.completed` event (`workspace_id`, `call_id`, `duration_seconds`, `occurred_at`) |
| `GET` | `/api/workspace` | List usage, calls, and outbox rows for the workspace identified by `x-api-key` |
| `POST` | `/api/outbox/process` | Trigger one pass of the outbox delivery worker |
| `POST` | `/api/outbox/[id]/replay` | Reset a `dead_letter` webhook back to `pending` (scoped to `x-api-key`) and trigger delivery |
| `GET` / `PATCH` / `POST` | `/api/mock-customer` | Inspect verified deliveries, toggle simulated `500` outages, and verify `X-Webhook-Signature` |

---

## 10-Minute Live Demo Flow

1. **Happy path & deduplication:** Click **Send New Call (90s)**, then **Resend Duplicate**. Verify usage stays at `1` call / `90s` and only one webhook appears in the receiver log.
2. **Late / out-of-order events:** Click **Send Late Call (Last Month, 180s)**. Confirm it creates/updates the previous `billing_month` row instead of today's.
3. **Retries, backoff & DLQ:** Toggle **Customer Endpoint** to **FAILING (500)**, send a new call, and click **Run Outbox Worker** repeatedly (waiting a few seconds between retries) until the job reaches `dead_letter`.
4. **Manual replay:** Toggle **Customer Endpoint** back to **HEALTHY (200)** and click **Replay** on the dead-letter row. Confirm it delivers with a valid HMAC-SHA256 signature.
5. **Tenant isolation:** Switch between **Workspace A** and **Workspace B** in the UI (demo impersonation toggle using each workspace's separate API key), then run `tests/isolation.test.ts` in the terminal to prove enforcement happens at the database layer.

---

## Known Demo Trade-offs

* The UI switcher holds both demo API keys in browser memory for quick presentation switching. In production, each user would authenticate to a single workspace via session/JWT or a server-verified API key hash.
* Outbox retries are triggered on ingestion and via `POST /api/outbox/process` for predictable live demos; in production, a scheduled cron job or dedicated background worker would poll that loop automatically.
* The mock customer receiver stores its recent delivery log and outage toggle in server memory (`globalThis`).
