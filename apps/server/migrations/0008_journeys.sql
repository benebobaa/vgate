-- M5: cross-service journeys (docs/journeys.md). A journey run is a run of kind `journey` (runs.service is the
-- journey's name); these tables index the `journey` block of its signed verdict.json, which stays the source of truth.
-- The block was checked against the manifest and the verdict before the run existed (src/bundles.ts
-- validateJourneyBinding), so every row here is what the signed verdict says.
--
-- A stage's `requireJourneys` lives in `stage_ladders.stages` jsonb next to `requireCriteria` (a ladder has no stages
-- table), defaulting to [] when absent: no column to add.

CREATE TABLE run_journeys (
  run_id uuid PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  journey text NOT NULL,
  env text NOT NULL,
  sealed boolean NOT NULL,
  -- Computed by the server from the members (isPartial): never taken from a document that says so.
  partial boolean NOT NULL,
  -- [{"from", "dependency", "to", "contract", "bytes"}]
  edges jsonb NOT NULL DEFAULT '[]',
  -- Titles of the tests a shared environment did not run.
  not_run jsonb NOT NULL DEFAULT '[]'
);
CREATE INDEX run_journeys_project_journey ON run_journeys (project_id, journey);

CREATE TABLE run_journey_members (
  run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  -- The order the verdict lists the members in.
  ord integer NOT NULL,
  name text NOT NULL,
  -- The project's service; null for a member from outside the project.
  service text,
  image text,
  -- sha256:<64 hex>; null for a local build of a sealed run.
  digest text,
  PRIMARY KEY (run_id, name)
);

-- Newest journey run per journey on a branch (GET /projects/{slug}/journeys).
CREATE INDEX runs_project_journey_branch ON runs (project_id, branch, service, seq DESC)
  WHERE kind = 'journey' AND service IS NOT NULL;

-- Journey runs of a release commit at a stage (release journeys and requireJourneys).
CREATE INDEX runs_project_journey_commit ON runs (project_id, commit_sha, stage, seq DESC)
  WHERE kind = 'journey' AND commit_sha IS NOT NULL;
