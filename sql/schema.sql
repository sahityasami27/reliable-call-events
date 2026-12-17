CREATE ROLE app_user LOGIN PASSWORD 'app_password';

CREATE TABLE workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  api_key TEXT UNIQUE NOT NULL,
  webhook_url TEXT NOT NULL,
  webhook_secret TEXT NOT NULL
);

CREATE TABLE call_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  provider_call_id TEXT NOT NULL UNIQUE,
  duration_seconds INT NOT NULL CHECK (duration_seconds >= 0),
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  raw_payload JSONB NOT NULL
);

CREATE TABLE workspace_usage (
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  billing_month DATE NOT NULL,
  call_count INT NOT NULL DEFAULT 0,
  total_seconds BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, billing_month)
);

CREATE TABLE webhook_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  call_event_id UUID NOT NULL REFERENCES call_events(id),
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead_letter')),
  attempt_count INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce Row-Level Security
ALTER TABLE call_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_events FORCE ROW LEVEL SECURITY;
ALTER TABLE workspace_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_usage FORCE ROW LEVEL SECURITY;
ALTER TABLE webhook_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_calls ON call_events
  USING (workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::UUID);

CREATE POLICY tenant_usage ON workspace_usage
  USING (workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::UUID);

CREATE POLICY tenant_outbox ON webhook_outbox
  USING (workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::UUID);

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO app_user;

-- Seed two workspaces pointing to a local Next.js mock customer endpoint
INSERT INTO workspaces (id, name, api_key, webhook_url, webhook_secret) VALUES
  ('11111111-1111-1111-1111-111111111111', 'Workspace A', 'key_workspace_a', 'http://localhost:3000/api/mock-customer', 'secret_a'),
  ('22222222-2222-2222-2222-222222222222', 'Workspace B', 'key_workspace_b', 'http://localhost:3000/api/mock-customer', 'secret_b');