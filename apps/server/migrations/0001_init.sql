-- The vgate server's schema (docs/architecture-platform.md, "Data model").
-- Applied once, in a transaction, under an advisory lock (migrate() in src/db.ts).

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Stored lower-cased: one account per address.
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  name text NOT NULL,
  -- argon2id (PHC string, Bun.password); null for an OIDC-only user.
  password_hash text,
  -- issuer + ' ' + sub of the identity provider, linked at the first OIDC sign-in.
  oidc_subject text UNIQUE,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  disabled boolean NOT NULL DEFAULT false,
  -- A password an admin set is temporary: the user must choose their own before doing anything else.
  must_change_password boolean NOT NULL DEFAULT false,
  locale text CHECK (locale IN ('id', 'en')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- sha256 of the cookie's token; the token itself is never stored.
  token_hash text NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expiry ON sessions (expires_at);

-- Sign-in attempts per key (account + address pair, address, account) and fixed window, reserved atomically
-- (INSERT ... ON CONFLICT ... RETURNING n) before any password is checked. See src/ratelimit.ts.
CREATE TABLE rate_counters (
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  n integer NOT NULL,
  PRIMARY KEY (key, window_start)
);

-- OIDC authorisation requests in flight: single use, short-lived.
CREATE TABLE oidc_states (
  state text PRIMARY KEY,
  code_verifier text NOT NULL,
  nonce text NOT NULL,
  return_to text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  repo_url text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('admin', 'qa_lead', 'engineer', 'stakeholder')),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members (user_id);

CREATE TABLE enrollment_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  issued_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX enrollment_tokens_project ON enrollment_tokens (project_id, created_at DESC);

CREATE TABLE runners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  key_id text NOT NULL UNIQUE,
  -- PEM-encoded Ed25519 SubjectPublicKeyInfo.
  public_key text NOT NULL UNIQUE,
  enrolled_by uuid REFERENCES users (id),
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_seen_at timestamptz
);
CREATE INDEX runners_project ON runners (project_id);

CREATE TABLE blobs (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size bigint NOT NULL CHECK (size >= 0),
  storage_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Uploads in progress: a pinned hash is never collected (its object may be being written right now).
CREATE TABLE blob_pins (
  sha256 text PRIMARY KEY,
  pinned_until timestamptz NOT NULL
);

-- Objects whose rows the collector has already deleted (committed): their storage objects are deleted afterwards, so
-- a crash in between leaves an orphan object to sweep, never a row without its object.
CREATE TABLE blob_tombstones (
  sha256 text PRIMARY KEY,
  storage_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bundles (
  -- The manifest's own id.
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  manifest jsonb NOT NULL,
  -- canonicalJson(manifest): what idempotency compares.
  manifest_canonical text NOT NULL,
  -- The vgate.signature/1 object; null for a manual bundle.
  signature jsonb,
  runner_id uuid REFERENCES runners (id),
  uploader_id uuid REFERENCES users (id),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'complete')),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK ((runner_id IS NULL) <> (uploader_id IS NULL))
);
CREATE INDEX bundles_pending ON bundles (created_at) WHERE state = 'pending';

-- The hashes a bundle's manifest lists, with the size it claims for each: what a blob upload is checked against.
-- Blobs are stored once, but possession is proven per project: a hash counts for a bundle only when its bytes were
-- uploaded to this bundle (received_at) or a completed run of the same project already holds it. A hash that only
-- another project holds is never "present" (no cross-project access, no existence oracle).
CREATE TABLE bundle_blobs (
  bundle_id uuid NOT NULL REFERENCES bundles (id) ON DELETE CASCADE,
  sha256 text NOT NULL,
  size bigint NOT NULL,
  received_at timestamptz,
  PRIMARY KEY (bundle_id, sha256)
);
CREATE INDEX bundle_blobs_sha ON bundle_blobs (sha256);

CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Newest-first ordering and pagination cursors.
  seq bigserial NOT NULL UNIQUE,
  bundle_id uuid NOT NULL UNIQUE REFERENCES bundles (id),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  service text,
  stage text NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  -- The outcome shown: the manifest's, or worse when a document disagrees.
  outcome text NOT NULL CHECK (outcome IN ('passed', 'failed', 'attention', 'neutral')),
  -- What the manifest claimed.
  claimed_outcome text NOT NULL,
  verdict text NOT NULL,
  summary text NOT NULL,
  commit_sha text,
  branch text,
  commit_dirty boolean NOT NULL,
  pr_number integer,
  pr_url text,
  ci jsonb,
  build_digest text,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  vgate_version text NOT NULL,
  runner_id uuid REFERENCES runners (id),
  uploader_id uuid REFERENCES users (id),
  consistency jsonb NOT NULL DEFAULT '[]',
  screenshots integer NOT NULL DEFAULT 0,
  -- The latest sign-off decision, and when the first one was made.
  approval text NOT NULL DEFAULT 'none' CHECK (approval IN ('none', 'approved', 'rejected')),
  first_signoff_at timestamptz
);
CREATE INDEX runs_project_seq ON runs (project_id, seq DESC);
CREATE INDEX runs_project_received ON runs (project_id, received_at);

CREATE TABLE run_files (
  run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  path text NOT NULL,
  sha256 text NOT NULL REFERENCES blobs (sha256),
  size bigint NOT NULL,
  media_type text NOT NULL,
  role text NOT NULL CHECK (role IN ('document', 'artifact')),
  kind text,
  schema text,
  test text,
  -- A document's parsed JSON (its payload when it is a signed envelope), only when the file is at most 256 KiB; null
  -- for artifacts, unparseable files and larger documents (document_truncated), which are read through the file URL.
  parsed jsonb,
  document_truncated boolean NOT NULL DEFAULT false,
  ord integer NOT NULL,
  PRIMARY KEY (run_id, path)
);
CREATE INDEX run_files_sha ON run_files (sha256);
CREATE INDEX run_files_run_sha ON run_files (run_id, sha256);

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
  comment text,
  user_id uuid NOT NULL REFERENCES users (id),
  -- The signer's project role when they signed.
  role text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_run ON approvals (run_id, at);

-- Append-only and hash-chained: hash = sha256(prev_hash || canonicalJson(entry)). See src/audit.ts.
CREATE TABLE audit_log (
  seq bigserial PRIMARY KEY,
  at timestamptz NOT NULL,
  project_id uuid REFERENCES projects (id),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'runner', 'system')),
  actor_id text,
  actor_name text,
  action text NOT NULL,
  target text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  prev_hash text NOT NULL,
  hash text NOT NULL
);
CREATE INDEX audit_log_project ON audit_log (project_id, seq DESC);

-- The database refuses to change, delete or truncate an audit entry. The table's owner can still disable the
-- triggers, so run the server as a role that does not own the schema (README: "A runtime role that cannot rewrite
-- history") and anchor the chain's head outside the database (GET /api/v1/audit/head).
CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();

CREATE TABLE notification_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('slack', 'email', 'webhook')),
  target text NOT NULL,
  events text[] NOT NULL,
  locale text NOT NULL DEFAULT 'en' CHECK (locale IN ('id', 'en')),
  filter jsonb,
  secret text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_rules_project ON notification_rules (project_id);

-- The outbox: written in the same transaction as the event, delivered by the worker with retries.
CREATE TABLE notification_outbox (
  id bigserial PRIMARY KEY,
  rule_id uuid NOT NULL REFERENCES notification_rules (id) ON DELETE CASCADE,
  event text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX notification_outbox_due ON notification_outbox (next_attempt_at) WHERE status = 'pending';
