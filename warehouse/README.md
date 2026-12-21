# Revolut warehouse job

This checkout contains the MCP producer and a single-owner PostgreSQL consumer.
The warehouse and its authenticated summary service live separately. Confirm
PostgreSQL and the target schema on hel before applying `migration.sql` once
under the warehouse change process. Keep these tables private. Give business
readers access only to `bank_business_transactions`.

Run `npm run verify:storage` locally with PostgreSQL tools on PATH as a non-root
user. It exercises `test.sql` in a disposable cluster.

## Daily run

Schedule `node_modules/.bin/tsx warehouse/run.ts` from the checkout once each
morning (suggested 07:00 UTC), without overlapping runs. The runner needs
Node 22, installed development dependencies, psql, and these environment values.

- `BANK_PGSERVICE` selects a libpq service available to the job user with
  non-interactive authentication, a trusted search path, temporary table
  permission and read/write access to the three bank tables.
- `BANK_MCP_URL` is the HTTPS /mcp endpoint with the full-detail date fields.
- Supply a current owner access token as `BANK_MCP_TOKEN` on each invocation,
  scoped to `read:bank_data` only. Token renewal belongs to the scheduler.

For initial reconciliation only, set `BANK_BACKFILL_FROM=2026-09-01` within
the MCP date range limit. This extends transaction history only. Balance
snapshots always describe the run date. Daily reads cover today in UTC and
the preceding 13 days. Failed or ambiguous reads return nonzero and retain
the prior data. The job reports only status. Keep statement and parameter
logging off for this private data. A successful read establishes pagination
completion, with history completeness still subject to the bank.

## Host verification

Expose `SELECT to_jsonb(s) AS bank FROM bank_summary s` in the warehouse's
authenticated /api/summary. Check status, last_sync, consent_expires_at and
weekly_expenses. Weeks start Monday on the MCP effective date, with booked
expense magnitudes separated by purpose and currency. After 26 hours without
success the view reports stale unless consent has expired.

Check the seven most recent UTC dates after the morning run and compare
September and October 2026 against EUR 326.11 and EUR 380.61 respectively.

```sql
SELECT count(*) = 7 AS seven_daily_fills
FROM bank_sync s
WHERE sync_date BETWEEN (now() AT TIME ZONE 'UTC')::date - 6
                    AND (now() AT TIME ZONE 'UTC')::date
  AND last_success IS NOT NULL
  AND EXISTS (SELECT FROM bank_balances WHERE snapshot_date = s.sync_date);

SELECT date_trunc('month', date::timestamp)::date AS month, sum(abs(amount)) AS eur
FROM bank_business_transactions
WHERE date >= DATE '2026-09-01' AND date < DATE '2026-11-01'
  AND currency = 'EUR' AND status = 'BOOK' AND flow_kind = 'expense'
GROUP BY 1 ORDER BY 1;
```
