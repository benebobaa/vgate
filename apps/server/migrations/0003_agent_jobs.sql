-- M2b: agent runners (docs/agents.md): the job queue, the per-project agent policy with its stop switch, the spend
-- ledger behind the daily cap, and the link from a run to the job it answers.

-- One per project; a project without a row has the defaults of src/agents.ts (agents are opt-in: disabled, cap 0).
CREATE TABLE agent_policies (
  project_id uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  -- Dollars of agent spend the project may run up per UTC day; 0 allows none.
  daily_usd_cap double precision NOT NULL DEFAULT 0 CHECK (daily_usd_cap >= 0),
  -- {"verify-pr": {"maxUsd", "maxMinutes"}, "reproduce-bug": {...}}: a job's budget, which a request may only lower.
  defaults jsonb NOT NULL,
  auto_verify_pull_requests boolean NOT NULL DEFAULT false,
  auto_reproduce_incidents boolean NOT NULL DEFAULT false,
  -- The stop switch: no job is handed out, running ones are told to stop at their next heartbeat.
  stopped boolean NOT NULL DEFAULT false,
  stopped_reason text,
  stopped_by uuid REFERENCES users (id),
  stopped_at timestamptz,
  updated_by uuid REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Newest-first ordering and pagination cursors.
  seq bigserial NOT NULL UNIQUE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('verify-pr', 'reproduce-bug')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  -- VerifyPrInput or ReproduceBugInput (openapi.yaml). Text from people in it is untrusted data for the agent.
  input jsonb NOT NULL,
  budget_usd double precision NOT NULL CHECK (budget_usd > 0),
  budget_minutes integer NOT NULL CHECK (budget_minutes > 0),
  -- How many times a runner claimed it (a lease that expired hands it back until the third).
  attempts integer NOT NULL DEFAULT 0,
  created_by_type text NOT NULL CHECK (created_by_type IN ('user', 'system')),
  created_by uuid REFERENCES users (id),
  created_by_name text,
  -- The incident a reproduce-bug job came from, when it did.
  incident_id uuid REFERENCES incidents (id) ON DELETE SET NULL,
  -- The claim in force (cleared when a lease expires and the job goes back to the queue).
  runner_id uuid REFERENCES runners (id),
  agent_harness text,
  agent_model text,
  agent_family text,
  -- The change author's family as the server knew it at claim time (a vgate.claim/1 author), or 'unknown'.
  author_family text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  lease_until timestamptz,
  heartbeat_at timestamptz,
  -- What the harness reported spending so far (monotonic, never above the budget).
  spent_usd double precision NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  result jsonb,
  error text,
  -- When the hourly audit found that a finished job's runs no longer resolve (flagged once).
  evidence_flagged_at timestamptz,
  CHECK ((created_by_type = 'user') = (created_by IS NOT NULL))
);
CREATE INDEX jobs_project_seq ON jobs (project_id, seq DESC);
CREATE INDEX jobs_queue ON jobs (project_id, seq) WHERE state = 'queued';
CREATE INDEX jobs_running ON jobs (lease_until) WHERE state = 'running';
CREATE INDEX jobs_verify_head ON jobs (project_id, (input ->> 'headSha')) WHERE kind = 'verify-pr';
CREATE INDEX jobs_runner ON jobs (runner_id) WHERE runner_id IS NOT NULL;

-- Spend as it was reported, one row per increase: the day's spend is the sum since 00:00 UTC, whatever day a job
-- started on.
CREATE TABLE agent_spend (
  id bigserial PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  usd double precision NOT NULL CHECK (usd > 0),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_spend_project_at ON agent_spend (project_id, at);

-- The job a run answers (manifest `job.id`), checked when the bundle arrived: running, claimed by the pushing runner.
ALTER TABLE runs ADD COLUMN job_id uuid REFERENCES jobs (id);
CREATE INDEX runs_job ON runs (job_id) WHERE job_id IS NOT NULL;
-- Verification runs take part in the decision rule (src/decisions.ts) next to decision runs; the author of a pull
-- request's head is looked up among all its runs' documents (separation of powers).
CREATE INDEX runs_project_head_judged ON runs (project_id, pr_head_sha, seq)
  WHERE pr_head_sha IS NOT NULL AND kind IN ('decision', 'verification');
CREATE INDEX runs_project_head ON runs (project_id, pr_head_sha) WHERE pr_head_sha IS NOT NULL;
