-- Rows for the `list-charges` load scenario (../load.yaml): ten shop customers, cust-load-0 to cust-load-9, with
-- twenty settled charges each (200 rows), so every request of the script reads twenty real rows from PostgreSQL
-- instead of an empty result. Applied once, before the app starts (it is the `postgres` dependency's `seed`), so the
-- table is created here with the app's own definition; the app's CREATE TABLE IF NOT EXISTS then finds it.
CREATE TABLE IF NOT EXISTS payments (
  id text PRIMARY KEY,
  reference text UNIQUE NOT NULL,
  customer_id text NOT NULL,
  amount bigint NOT NULL,
  currency text NOT NULL,
  status text NOT NULL,
  acquirer_ref text NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO payments (id, reference, customer_id, amount, currency, status, acquirer_ref, captured_at)
SELECT
  format('ch_loadseed%s_%s', c, n),
  format('load-seed-%s-%s', c, n),
  format('cust-load-%s', c),
  1000 + n * 25,
  'USD',
  'succeeded',
  format('acq_loadseed_%s_%s', c, n),
  now() - make_interval(mins => n)
FROM generate_series(0, 9) AS c, generate_series(1, 20) AS n
ON CONFLICT DO NOTHING;
