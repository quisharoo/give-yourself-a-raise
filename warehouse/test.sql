-- Run only inside the disposable storage verification cluster.
\ir migration.sql
CREATE TEMP TABLE fixture AS SELECT $json$
{
  "day":"2026-10-01","result":"ok","expiry":"2099-12-01T00:00:00Z",
  "accounts":[{"account_ref":"a","balances":[{"amount_decimal":"9007199254740993.12345","currency":"EUR"}]}],
  "transactions":[
    {"transaction_ref":"x","account_ref":"a","date":"2026-10-01","booking_date":"2026-10-01",
     "value_date":"2026-10-02","amount_decimal":"-0.11","currency":"EUR","merchant":"Example",
     "raw_descriptor":"Example's shop","status":"PDNG","purpose":"business","flow_kind":"expense"},
    {"transaction_ref":"y","account_ref":"a","date":"2026-10-01","amount_decimal":"-0.22",
     "currency":"EUR","merchant":"Test","raw_descriptor":"Test","status":"BOOK",
     "purpose":"personal","flow_kind":"expense"}
  ]
}
$json$::jsonb AS data;

SELECT encode(convert_to(data::text,'UTF8'),'hex') AS payload FROM fixture \gset
\ir ingest.sql
DO $$ BEGIN
  ASSERT (SELECT weekly_expenses->0->>'business' = '0' FROM bank_summary);
END $$;

UPDATE fixture SET data = jsonb_set(data,'{transactions,0,status}','"BOOK"');
SELECT encode(convert_to(data::text,'UTF8'),'hex') AS payload FROM fixture \gset
\ir ingest.sql
DO $$ BEGIN
  ASSERT (SELECT count(*) = 2 FROM bank_transactions);
  ASSERT (SELECT count(*) = 1 FROM bank_business_transactions);
  ASSERT (SELECT count(*) = 1 AND min(amount) = 9007199254740993.12345 FROM bank_balances);
  ASSERT (SELECT status = 'ok' AND weekly_expenses->0->>'business' = '0.11'
          AND weekly_expenses->0->>'personal' = '0.22' FROM bank_summary);
END $$;

SELECT encode(convert_to('{"day":"2026-10-01","result":"stale"}','UTF8'),'hex') AS payload \gset
\ir ingest.sql
DO $$ BEGIN
  ASSERT (SELECT status = 'stale' AND last_sync IS NOT NULL AND consent_expires_at IS NOT NULL FROM bank_summary);
  ASSERT (SELECT count(*) = 1 FROM bank_balances);
END $$;
