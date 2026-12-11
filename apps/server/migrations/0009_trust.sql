-- Trust (docs/trust.md): an auditor role, audit tokens, anchors of the audit chain reported back to the server, and the
-- runner's request signature kept with the bundle so anyone can check it later.

-- The auditor: read-only on a project's audit, runs, evidence and releases, and nothing else (src/auth.ts).
ALTER TABLE project_members DROP CONSTRAINT project_members_role_check;
ALTER TABLE project_members
  ADD CONSTRAINT project_members_role_check CHECK (role IN ('admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'));

-- A read token acts as a stakeholder (the default) or as an auditor of its one project.
ALTER TABLE read_tokens
  ADD COLUMN role text NOT NULL DEFAULT 'stakeholder' CHECK (role IN ('stakeholder', 'auditor'));

-- Audit tokens (vga_...): instance-wide, read-only access to the audit chain (GET /audit/head, /audit/verify,
-- /audit/entries) and the one write that reports an anchor back (POST /audit/anchors). Only sha256(token) is stored.
-- An instance admin issues them; the job that anchors the chain from outside the server's operators holds one.
CREATE TABLE audit_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  token_sha256 text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz
);

-- Anchors that `vgate audit anchor` reported back: the head (seq, hash) somebody outside the server wrote down. The
-- server accepts one only when its own chain has exactly that hash at that seq, so a row here is never a claim the
-- chain contradicts. It is information for the trust receipt; the proof is `vgate audit verify` run from outside.
CREATE TABLE audit_anchors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key to audit_log: POST /audit/anchors checks the hash at that seq, and a foreign key would make
  -- TRUNCATE audit_log fail on the key instead of on the append-only guard (test/security.test.ts L10).
  seq bigint NOT NULL,
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  -- When the anchoring job says it wrote the anchor (its clock), and when the server heard about it (the server's).
  anchored_at timestamptz NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT now(),
  -- A label for where the operator keeps it ("git: acme/vgate-anchors"); never a credential.
  location text,
  -- Whether an RFC 3161 timestamp from a timestamp authority accompanies the anchor, and which authority.
  tsa text,
  reported_by_type text NOT NULL CHECK (reported_by_type IN ('user', 'audit_token')),
  reported_by_id text NOT NULL,
  reported_by_name text,
  UNIQUE (seq, hash)
);
CREATE INDEX audit_anchors_seq ON audit_anchors (seq);

-- The runner's signature over the upload request (`POST /api/v1/bundles <date> <body sha256>`, docs/push.md): the
-- bundle row already keeps the manifest's own vgate.signature/1; this keeps the request's, with what it covers.
-- {keyId, date, bodySha256, signature}; null for a manual bundle and for bundles uploaded before this migration.
ALTER TABLE bundles ADD COLUMN upload_signature jsonb;
