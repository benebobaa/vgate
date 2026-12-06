-- M4: acceptance criteria (docs/criteria.md): per-run criteria rows for queries, and manual criteria evidence links.
-- The stored `vgate.criteria/1` document in `run_files` / `blobs` stays the source of truth; these tables index it.
-- Stage ladder `requireCriteria` lives in `stage_ladders.stages` jsonb (defaulting to false when absent).

CREATE TABLE run_criteria (
  run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  service text NOT NULL,
  story text NOT NULL,
  criterion_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'accepted', 'retired')),
  verified_by text NOT NULL CHECK (verified_by IN ('auto', 'manual')),
  reason text,
  given text NOT NULL,
  when_ text NOT NULL,
  then_ text NOT NULL,
  ticket text,
  url text,
  priority text CHECK (priority IN ('high', 'medium', 'low')),
  state text NOT NULL CHECK (state IN ('passed', 'failed', 'untested', 'manual', 'draft', 'retired')),
  tests jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (run_id, criterion_id)
);
CREATE INDEX run_criteria_project_service ON run_criteria (project_id, service, criterion_id);

-- Criteria ids named in a manual bundle's manifest (`criteria: ["CHECKOUT-AC2"]`).
CREATE TABLE run_manual_criteria (
  run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  criterion_id text NOT NULL,
  PRIMARY KEY (run_id, criterion_id)
);

-- Lookup of the newest gate run per service on a branch (GET /projects/{slug}/criteria).
CREATE INDEX runs_project_gate_branch ON runs (project_id, branch, service, seq DESC)
  WHERE kind = 'gate' AND service IS NOT NULL;

-- Lookup of gate and manual runs on a release build digest per stage (release criteria & requireCriteria).
CREATE INDEX runs_project_criteria_digest ON runs (project_id, build_digest, stage, kind, seq DESC)
  WHERE build_digest IS NOT NULL AND kind IN ('gate', 'manual');
