-- M2b security round (M2): persist the attested author family from a runner's vgate.decision/1 or vgate.claim/1
-- document directly on `runs`, so documents larger than 256 KiB (stored with `run_files.parsed = NULL` and
-- `document_truncated = true`) still enforce separation of powers at claim time.
ALTER TABLE runs ADD COLUMN author_family text;
