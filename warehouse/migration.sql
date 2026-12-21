BEGIN;

CREATE TABLE bank_transactions (
  transaction_ref text PRIMARY KEY,
  account_ref text NOT NULL,
  date date NOT NULL,
  booking_date date,
  value_date date,
  amount numeric NOT NULL,
  currency text NOT NULL,
  status text NOT NULL,
  merchant text NOT NULL,
  raw_descriptor text NOT NULL,
  purpose text NOT NULL,
  project text,
  flow_kind text NOT NULL,
  matched_rule_id text,
  ingested_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX bank_expense_dates ON bank_transactions (date, purpose, currency)
  WHERE status = 'BOOK' AND flow_kind = 'expense';

CREATE VIEW bank_business_transactions AS
  SELECT * FROM bank_transactions WHERE purpose = 'business';

CREATE TABLE bank_balances (
  snapshot_date date NOT NULL,
  account_ref text NOT NULL,
  position_index integer NOT NULL,
  amount numeric NOT NULL,
  currency text NOT NULL,
  balance_type text,
  reference_date date,
  last_change_date_time timestamptz,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (snapshot_date, account_ref, position_index)
);

CREATE TABLE bank_sync (
  sync_date date PRIMARY KEY,
  last_attempt timestamptz NOT NULL DEFAULT now(),
  last_success timestamptz,
  result text NOT NULL CHECK (result IN ('ok','stale','consent_expired')),
  consent_expires_at timestamptz
);

CREATE VIEW bank_summary AS
WITH latest AS (
  SELECT * FROM bank_sync ORDER BY last_attempt DESC LIMIT 1
), weekly AS (
  SELECT date_trunc('week', date::timestamp)::date AS week_start, currency,
    coalesce(sum(abs(amount)) FILTER (WHERE purpose = 'business'), 0)::text AS business,
    coalesce(sum(abs(amount)) FILTER (WHERE purpose = 'personal'), 0)::text AS personal,
    coalesce(sum(abs(amount)) FILTER (WHERE purpose = 'unassigned'), 0)::text AS unassigned
  FROM bank_transactions WHERE status = 'BOOK' AND flow_kind = 'expense'
  GROUP BY 1, 2
)
SELECT CASE
  WHEN result = 'consent_expired' OR consent_expires_at <= now() THEN 'consent_expired'
  WHEN result = 'ok' AND last_success >= now() - interval '26 hours' THEN 'ok'
  ELSE 'stale' END AS status,
  (SELECT max(last_success) FROM bank_sync) AS last_sync,
  consent_expires_at,
  coalesce((SELECT jsonb_agg(weekly ORDER BY week_start DESC, currency) FROM weekly),
           '[]'::jsonb) AS weekly_expenses
FROM (VALUES (1)) seed(n) LEFT JOIN latest ON true;
COMMIT;
