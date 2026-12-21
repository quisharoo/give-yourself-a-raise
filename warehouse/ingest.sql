BEGIN;
CREATE TEMP TABLE batch ON COMMIT DROP AS
SELECT convert_from(decode(:'payload', 'hex'), 'UTF8')::jsonb AS data;

INSERT INTO bank_transactions
SELECT t.transaction_ref, t.account_ref, t.date, t.booking_date, t.value_date,
       t.amount_decimal, t.currency, t.status, t.merchant, t.raw_descriptor,
       t.purpose, t.project, t.flow_kind, t.matched_rule_id, now()
FROM batch, jsonb_to_recordset(data->'transactions') AS t(
  transaction_ref text, account_ref text, date date, booking_date date, value_date date,
  amount_decimal numeric, currency text, status text, merchant text, raw_descriptor text,
  purpose text, project text, flow_kind text, matched_rule_id text
)
ON CONFLICT (transaction_ref) DO UPDATE SET
  (date, booking_date, value_date, amount, currency, status, merchant, raw_descriptor,
   purpose, project, flow_kind, matched_rule_id, ingested_at) =
  (excluded.date, excluded.booking_date, excluded.value_date, excluded.amount,
   excluded.currency, excluded.status, excluded.merchant, excluded.raw_descriptor,
   excluded.purpose, excluded.project, excluded.flow_kind, excluded.matched_rule_id, now());

DELETE FROM bank_balances USING batch
WHERE snapshot_date = (data->>'day')::date AND data->>'result' = 'ok';

INSERT INTO bank_balances
SELECT (data->>'day')::date, account->>'account_ref', idx,
       (balance->>'amount_decimal')::numeric, balance->>'currency', balance->>'type',
       (balance->>'reference_date')::date, (balance->>'last_change_date_time')::timestamptz, now()
FROM batch, jsonb_array_elements(data->'accounts') AS a(account),
     jsonb_array_elements(account->'balances') WITH ORDINALITY AS b(balance, idx);

INSERT INTO bank_sync (sync_date, result, last_success, consent_expires_at)
SELECT (data->>'day')::date, data->>'result',
       CASE WHEN data->>'result' = 'ok' THEN now() END,
       CASE WHEN data ? 'expiry' THEN (data->>'expiry')::timestamptz
            ELSE (SELECT consent_expires_at FROM bank_sync ORDER BY last_attempt DESC LIMIT 1) END
FROM batch
ON CONFLICT (sync_date) DO UPDATE SET
  last_attempt = now(), result = excluded.result,
  last_success = coalesce(excluded.last_success, bank_sync.last_success),
  consent_expires_at = excluded.consent_expires_at;
COMMIT;
