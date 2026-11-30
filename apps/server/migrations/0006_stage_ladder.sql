-- M2c: the stage ladder, releases, sign-offs, promotions, CI identities (OIDC) and read tokens (docs/stages.md).

-- One ladder per project, on the server and never in the repository; a project without a row has none.
CREATE TABLE stage_ladders (
  project_id uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  -- [{"name", "signOff": {"required", "roles"}}] in ladder order (validated in src/stages.ts).
  stages jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users (id)
);

-- CI identities: an OIDC issuer plus exact claims, and what a job that proves them may do. Removing one is a soft delete
-- so runs of its ephemeral runners keep their origin; deleted identities never match a token.
CREATE TABLE ci_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  issuer text NOT NULL,
  -- {"repository", "ref"?, "workflowRef"?, "environment"?}: matched exactly, an omitted claim is not checked.
  claims jsonb NOT NULL,
  push_stages text[] NOT NULL DEFAULT '{}',
  can_create_releases boolean NOT NULL DEFAULT false,
  can_promote text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES users (id),
  last_exchanged_at timestamptz,
  -- The repository's numeric id (GitHub repository_id, GitLab project_id), pinned at the first successful exchange:
  -- a repository renamed, transferred or deleted and re-created under the same name never matches again.
  repository_id text,
  deleted_at timestamptz
);
CREATE INDEX ci_identities_project ON ci_identities (project_id, issuer) WHERE deleted_at IS NULL;
-- One live identity per (project, issuer, claims): two would make every matching token ambiguous (403).
CREATE UNIQUE INDEX ci_identities_unique_live ON ci_identities (project_id, issuer, claims) WHERE deleted_at IS NULL;

-- Ephemeral runners made by a token exchange: a key valid until expires_at, tied to the identity that minted it and to
-- the claims of the job's token. An expired one is refused like a revoked one (src/routes/runners.ts runnerByKeyId).
ALTER TABLE runners ADD COLUMN ci_identity_id uuid REFERENCES ci_identities (id);
ALTER TABLE runners ADD COLUMN ci_claims jsonb;
ALTER TABLE runners ADD COLUMN expires_at timestamptz;
ALTER TABLE runners ADD CONSTRAINT runners_ephemeral_complete CHECK (
  (ci_identity_id IS NULL AND ci_claims IS NULL AND expires_at IS NULL)
  OR (ci_identity_id IS NOT NULL AND ci_claims IS NOT NULL AND expires_at IS NOT NULL)
);
CREATE INDEX runners_ci_identity ON runners (ci_identity_id) WHERE ci_identity_id IS NOT NULL;

-- A release: one version, its commit and one image digest per service. Never changes after it is created.
CREATE TABLE releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Newest-first ordering and pagination cursors.
  seq bigserial NOT NULL UNIQUE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  version text NOT NULL,
  commit_sha text NOT NULL,
  change_id text,
  -- [{"service", "digest"}] sorted by service: what idempotency compares.
  builds jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- 'ci' when the creating runner is an ephemeral CI credential, else 'runner' (people never create releases).
  created_by_type text NOT NULL CHECK (created_by_type IN ('runner', 'ci')),
  created_by_runner uuid NOT NULL REFERENCES runners (id),
  UNIQUE (project_id, version)
);
CREATE INDEX releases_project_seq ON releases (project_id, seq DESC);

CREATE TABLE release_signoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  release_id uuid NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
  stage text NOT NULL,
  user_id uuid NOT NULL REFERENCES users (id),
  -- The signer's project role when they signed.
  role text NOT NULL CHECK (role IN ('stakeholder', 'qa_lead', 'admin')),
  decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
  comment text,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX release_signoffs_release ON release_signoffs (release_id, stage, user_id, at DESC);

CREATE TABLE release_promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  release_id uuid NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
  stage text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  by_type text NOT NULL CHECK (by_type IN ('user', 'runner', 'ci')),
  by_user uuid REFERENCES users (id),
  by_runner uuid REFERENCES runners (id),
  -- {"runIds": [...], "signOffIds": [...]}: what made the release eligible, frozen at promotion.
  evidence jsonb NOT NULL,
  UNIQUE (release_id, stage),
  CHECK ((by_type = 'user') = (by_user IS NOT NULL)),
  CHECK ((by_type = 'user') = (by_runner IS NULL))
);

-- Single-use ID tokens: the jti of every token that was exchanged, kept until it can no longer be presented.
CREATE TABLE oidc_jti (
  issuer text NOT NULL,
  jti text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (issuer, jti)
);
CREATE INDEX oidc_jti_expiry ON oidc_jti (expires_at);

-- Read tokens (vgr_...): only sha256(token) is stored.
CREATE TABLE read_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  token_sha256 text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX read_tokens_project ON read_tokens (project_id, created_at DESC);

-- A release's digests are matched against runs of the project: the lookup the ladder evaluation does.
CREATE INDEX runs_project_digest ON runs (project_id, build_digest, stage)
  WHERE build_digest IS NOT NULL AND kind IN ('decision', 'verification');
