-- M2a: change-level evidence (changes and KPIs), escaped defects (incidents), sign-off as a GitHub commit status.

-- The change a run belongs to and what producing it cost (manifest `change` and `cost`, packages/schema/bundle.ts).
ALTER TABLE runs
  ADD COLUMN change_id text,
  ADD COLUMN change_revert boolean NOT NULL DEFAULT false,
  ADD COLUMN cost_usd double precision,
  ADD COLUMN cost_input_tokens double precision,
  ADD COLUMN cost_output_tokens double precision,
  ADD COLUMN cost_agent text,
  -- The pull request's head commit (full): where the vgate/sign-off status goes. Never from a manual upload.
  ADD COLUMN pr_head_sha text;

-- An approval by a qa_lead or admin, with a comment, that a service or stage which decided on an earlier commit will
-- not decide on this one (it was removed): its missing decision no longer holds the commit (src/decisions.ts).
ALTER TABLE approvals ADD COLUMN acknowledges_missing boolean NOT NULL DEFAULT false;
-- Changes: the page picks change ids by their latest run, KPIs by their first; facts then read only those changes.
CREATE INDEX runs_project_change ON runs (project_id, change_id, seq) WHERE change_id IS NOT NULL;
CREATE INDEX runs_project_change_received ON runs (project_id, change_id, received_at) WHERE change_id IS NOT NULL;
CREATE INDEX runs_project_change_decision ON runs (project_id, change_id, seq)
  INCLUDE (outcome, approval) WHERE change_id IS NOT NULL AND kind = 'decision';
-- The latest decision run for a pull request's head commit (the GitHub status is computed from it).
CREATE INDEX runs_project_head_decision ON runs (project_id, pr_head_sha, seq)
  WHERE pr_head_sha IS NOT NULL AND kind = 'decision';

-- Escaped defects: bugs found after a change shipped.
CREATE TABLE incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Newest-first ordering and pagination cursors.
  seq bigserial NOT NULL UNIQUE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  title text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  detected_at timestamptz NOT NULL,
  description text,
  link text,
  change_id text,
  service text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  regression_test text,
  reported_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX incidents_project_seq ON incidents (project_id, seq DESC);
CREATE INDEX incidents_project_detected ON incidents (project_id, detected_at);
CREATE INDEX incidents_project_change ON incidents (project_id, change_id) WHERE change_id IS NOT NULL;

-- One GitHub repository per project, its token encrypted at rest (AES-256-GCM with VGATE_SECRET_KEY, src/secrets.ts).
CREATE TABLE github_integrations (
  project_id uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  repo text NOT NULL,
  token_ciphertext text NOT NULL,
  configured_by uuid REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_delivered_at timestamptz,
  last_error text
);
-- One project per repository: two projects setting statuses on the same commits would overwrite each other's.
CREATE UNIQUE INDEX github_integrations_repo ON github_integrations (lower(repo));

-- The notification outbox also carries GitHub commit statuses: a row is for a rule or for a project's integration.
ALTER TABLE notification_outbox ALTER COLUMN rule_id DROP NOT NULL;
ALTER TABLE notification_outbox
  ADD COLUMN github_project_id uuid REFERENCES projects (id) ON DELETE CASCADE,
  -- Set while a worker is delivering the row: a new event for the same commit then queues a fresh row instead of
  -- folding into one whose state was already read.
  ADD COLUMN in_flight_until timestamptz,
  ADD CONSTRAINT notification_outbox_target CHECK ((rule_id IS NULL) <> (github_project_id IS NULL));
CREATE INDEX notification_outbox_github_pending ON notification_outbox (github_project_id, (payload ->> 'headSha'))
  WHERE status = 'pending' AND github_project_id IS NOT NULL;
