# Banking MCP financial contract

The MCP gives agents the same stored classifications, exact per-currency totals, connection health, and recurring-charge evidence. Bank transactions are fetched on demand. The application stores encrypted connections, fetch metadata, classification rules, one-off labels, and opaque identity evidence. It does not store a transaction history.

## Classification reads and writes

`list_classification_rules` returns the authenticated owner's rules and supported transaction overrides. Listing and editing classifications does not require active bank consent. Use `id` or `merchant` to select rules, or `transaction_ref` to select a single override. The `kind` selector accepts `rules`, `overrides` or `all`. Either record type can be filtered by stored `purpose`, `project` and `flow_kind`.

Bank reads require `read:bank_data`. These label tools require both `read:bank_data` and the separate `write:classifications` OAuth permission:

- `upsert_classification_rule` saves a rule by `id`.
- `delete_classification_rule` deletes a rule by `id`.
- `set_transaction_override` saves one-off labels for a supported observed `transaction_ref`. Pass only `transaction_ref` and `labels: null` to clear a one-off and resume current merchant rules or heuristic classification. A clear returns `override: null`, including when no override exists.

The server checks the write permission before calling any classification storage function. Existing read tokens cannot change labels. Bank tools cannot move money.

A rule matches either an exact canonical `merchant_key` or case-insensitive literal `merchant_text` in the merchant descriptor. Text is not a regular expression. Optional constraints are `exact_amount`, `except_amount`, `direction`, `account_ref`, and `zero_amount`. Amount constraints include currency and use decimal strings. Higher `priority` wins. Equal priorities use ascending rule ID. Inputs have bounded strings and reject unknown fields.

Rules assign `purpose`, nullable `project`, and nullable `flow_kind`. Purpose is `business`, `personal`, or `unassigned`. Economic flows are `expense`, `income`, `revenue`, `refund`, `transfer`, and `unknown`. A one-off override wins purpose, project, and explicit flow labels over merchant rules and generic funding defaults. Its flow cannot replace bank-backed internal movement, a refund, or a reversal.

Each MCP read loads one classification snapshot and uses it for transaction rows, exact totals, spending estimates, both comparison periods, and recurrence. Production snapshot reads select rules and supported overrides in one database statement. Changed classifications invalidate existing paging fingerprints.

### Check a rule before saving it

`preview_classification_rule` requires only read access and active bank consent. It simulates a complete rule against booked rows in the selected accounts and dates, defaulting to a 90-day window. An existing ID simulates replacement. To preview deletion, supply `delete_rule_id` instead of `rule`.

```json
{
  "rule": {
    "id": "coffee-supplies",
    "priority": 10,
    "merchant_text": "Coffee kiosk",
    "direction": "debit",
    "except_amount": null,
    "purpose": "business",
    "project": "Office",
    "flow_kind": "expense"
  },
  "example_limit": 3
}
```

Check `changed_count` and `affected_totals` for transactions whose purpose, project or flow would change. Each contributes once, even when several labels change. `matched_after` counts winning rule matches including those subject to one-off overrides. `provenance_only` counts changes to the winning rule or purpose source with unchanged labels. Examples show up to 10 changed rows, with 5 by default and 0 for totals only. The usual bank read records fetch and identity evidence. The preview saves no rules or overrides and cannot predict future transactions.

## Owner defaults and seed migration

The owner defaults include these INCREMNT expenses:

- ChatGPT, OpenRouter, Render, Register365, Hetzner, Upstash, Vercel, Cursor, and Lovable.
- Intellectual Property Office and Companies Registration Office, including truncated bank descriptors.
- Join Brands and nonzero Apple bills other than exactly EUR 9.99.

Exactly EUR 9.99 Apple bills are personal. Google Play, Exchanged to USD, Kevin Byrne, Paul Michael McCarthy, Amazon, and Amazon Prime are personal. Currency exchange remains a transfer. Amazon Prime and Upstash have distinct merchant aliases before the broader Amazon and Vercel aliases. Apple Distribution credit receipts are INCREMNT revenue, not gross App Store sales or profit.

A versioned atomic seed migration adds the defaults once. It repairs the unchanged legacy Apple rule's missing project and zero-amount exclusion. Existing user edits survive. Missing legacy rules are preserved when upgrading an existing rule set. Deleting a seed after migration does not recreate it on later reads or restarts. Merchant aliases contain names, while database records contain owner preferences.

## Stable references and safe overrides

The current account identity uses provider, country and the validated Enable Banking `identification_hash`. The app looks for exactly one matching UID in the session’s `accounts_data` first, then falls back to validated account details. This lets a unique session hash survive changes to currency or account type and temporary detail outages. A transaction adds its bank `entry_reference`, or `transaction_id` when no entry reference exists. A subject-scoped HMAC uses the server encryption key, independently of the bank session and rotating account UID. Rotating that server key changes these references.

The provider documents `identification_hash` for matching accounts across sessions in its [API reference](https://enablebanking.com/docs/api/reference/). Local verification simulates a reconnect with rotated session and account IDs. It does not establish a real future provider reconnect outcome.

The application retains only opaque references and hashes of observed identity evidence. It does not use merchant, date, or amount similarity to reconcile transactions. Dashboard and MCP reads observe current bank identity evidence through the same policy before classification. Duplicate bank identities and contradictory evidence disable overrides conservatively, including previously saved labels. No duplicate ordinal becomes an override identity.

Check `account_ref_stability` on each account. A `stable` reference can survive a reconnect. The app can still recognise older references that include currency and account type when the detail hash matches. If multiple accounts share a hash, legacy disambiguation requires matching details for every member and a unique legacy identity for the account.

Without usable identity evidence the account remains readable under a session-bound reference. The reason is `details_unavailable`, `details_invalid`, `no_identification_hash` or `duplicate_identity`. Transactions with missing, duplicate, or conflicting identity evidence return `override_supported: false` and an explicit `override_reason`. Supported identities return a null reason. Saving labels refuses unsupported, unknown, or other-owner references. Clearing deletes only the caller's stored override and can remove disabled labels without making an ambiguous identity eligible again. Session-bound references need an independently verified mapping to work after a reconnect.

For recovery, set the private server variable `BANK_ACCOUNT_REF_ALIASES` to a JSON array of pairs like `[["<old account_ref>", "<current stable account_ref>"]]`. Use full references from a trusted private record linking both to the same owner's account. Never infer matches from account order, names or balances. Keep the mapping out of source control and logs. Multiple old references may point to one stable reference. Malformed input, repeated sources or chains disable the entire mapping. The resolver ignores aliases that conflict with current references and targets that do not uniquely identify a stable account for this owner.

Historical filters and account-scoped rules accept these aliases. Responses retain the current account reference. No stored records are rewritten. Transaction overrides still require their own transaction identity evidence.

Cursors remain signed for the bank session, user, fixed query, result fingerprint, and 15-minute expiry. A reconnect requires restarting paging even when transaction references remain stable. No cursor database is used.

## Exact totals, pending charges, and response limits

`get_transaction_totals` and `find_transactions` default to `BOOK`. Decimal-string debit, credit, and net totals cover all matching bank-returned rows before pagination. Classified totals separately report each economic flow. Currencies remain separate. Bank-history completeness and card-balance reconciliation are not guaranteed.

For a `BOOK` request, `pending` reports separate `PDNG` totals with the same dates, accounts, merchant, amount, and financial filters. Pending charges never enter booked totals. A different explicit status retains its existing meaning.

`find_transactions` returns at most 50 complete rows. A row budget and a 16,000-byte serialized MCP tool-result budget can shorten the page. The result retains JSON text and structured data for client compatibility. `page_limited_by_size` reports shortening, and `next_cursor` continues after the last emitted row. Metadata that cannot fit with one row produces an explicit request error suggesting narrower filters. Full detail adds the raw merchant descriptor and classification evidence.

## Freshness and recurrence

Fetch metadata records the last attempt and `last_success`. A failed attempt preserves successful coverage. Only the latest attempt updates that state. A broad read can finish after a newer narrow attempt and independently advance `broad_success` within the same connection generation. A replacement window must finish no earlier, end no earlier, cover at least as many days, and include the previous status coverage. Daily rolling history windows qualify. The watermark describes one actual read and never combines separate windows. A replacement connection starts a new generation. Request dates, status, pagination completion, observed dates, and unknown history completeness remain explicit.

Recurring analysis consumes booked expenses and request-local successful fetch evidence. It groups streams by account, merchant, currency, purpose, and project. Weekly, fortnightly, monthly, and quarterly inference require at least three observations. Annual inference permits two. Supported concurrent amount streams can separate bills from one merchant. Month-end calendar addition clamps to the last valid day.

In `get_recurring_transactions`, use `merchant`, `cadence` (including `unknown`), `confidence`, `charge_state` and `min_observations` to narrow the streams. `latest_change` compares the last two amounts of an inferred stream. `next_from` and `next_to` select inclusive predicted dates independently of the bank history window. Sort by `merchant`, `next_due` (unknowns last), `recent` or `largest` (within currency). Check `evaluated_on` when interpreting `days_until_expected`. A negative value alone cannot establish that a payment was missed.

`cadence_totals` sums each matching stream’s last charge once by currency and known cadence before paging. This includes historical streams. Treat these figures as observed amounts. `amount_changes_truncated` flags a stream with more than ten price changes. Set `include_merchant_changes` to false to omit the separate cross-account observations. Stream-specific filters such as cadence do not apply to those observations.

Business merchants with a single observation remain visible as insufficient-evidence candidates. They do not acquire a predicted billing date. `merchant_amount_changes` separately reports observed merchant amount changes across accounts, with account provenance and an explicit warning that the same subscription has not been proved. Those observations do not establish recurring identity or overdue status.

Overdue-not-observed requires supported cadence and a fresh, completed request covering the expected date through the evaluation date. It is not proof of cancellation or nonbilling. Failed reads, pending charges, insufficient history, stale coverage, and ambiguous charges cannot establish an overdue charge. `history_complete` remains `unknown` because provider pagination does not prove complete historical bank activity.

## Tool arguments

`get_connection_status({contract_only: true})` returns only the caller’s granted tool names and sorted input fields in `contract.tools`, plus enum choices keyed by `tool.field` in `contract.choices`. It reads neither stored accounts nor the bank.

`get_connection_status` includes the account references and available account types and currencies without reading balances or transactions. `get_account_summary` accepts selected `account_refs` and reports counts by status and the transaction currencies observed in the requested period. Search, totals, spending summaries, comparisons and recurring reports accept an optional nonempty `account_refs` array. Omit it to include all linked accounts. Unknown references fail before account data is fetched.

`get_connection_status` reads the provider's actual consent expiry and warns within seven days. Expired consent returns a clear reconnect error.

For example, `find_transactions` accepts:

```json
{
  "account_refs": ["acc_reference_from_get_account_summary"],
  "date_from": "2026-10-01",
  "date_to": "2026-10-31",
  "merchant": "coffee",
  "min_amount": "0.10",
  "status": "BOOK",
  "limit": 50
}
```

Search and totals share date, merchant, category, absolute `min_amount`, absolute `max_amount`, account and status filters. Amount bounds accept numbers or exact decimal strings. Dates must be real calendar dates, ordered and at most 366 days apart. Dates default to the last 30 days. `get_transaction_totals` takes the same filters without `limit`, `detail`, `sort` or `cursor` and returns no rows. Pass `next_cursor` as `cursor` for the next page. Omit other filters or repeat them unchanged. Check `page_offset`, `remaining_count` and `cursor_expires_at` for progress. Sort by `newest` (default), `oldest`, `largest` or `smallest`. Amount order uses exact magnitudes within currency.

Search, totals and breakdowns also support these filters together.

- Use `merchant_key` for exact matches. Full detail returns this key and `direction`. Both `merchant` and `exclude_merchant` test literal text in the merchant name or descriptor, ignoring case.
- Use `purpose_source`, `classification_source`, `confidence`, `matched_rule_id`, `override_supported` and `has_project` to audit labels. A rule can match even when a one-off label takes precedence.
- Use `direction` (`debit` or `credit`), `event_kind`, `zero_amount` and `week_part` (`weekday` or `weekend`) to select activity by bank evidence.

Supported bank statuses are `BOOK`, `CNCL`, `HOLD`, `OTHR`, `PDNG`, `RJCT` and `SCHD`. Missing or unrecognized status becomes local `UNKNOWN`, never booked. The default booked query retrieves all available statuses and enforces `BOOK` locally. Other explicit bank codes are forwarded to the provider and enforced locally. `all` and `UNKNOWN` omit the provider status filter. `all` adds `status_counts` and `totals_by_status` so pending amounts stay distinct from settled ones. Monthly summaries and comparisons use only `BOOK` rows, report excluded status counts, and label their monthly projections as estimates alongside exact period totals.

Balance and transaction `amount_decimal` strings are authoritative. Direction comes from `CRDT` or `DBIT`, independently of the provider amount's sign. Malformed amounts or directions fail with a safe error. Zero amount does not establish an authorization, and a credit does not establish a refund: only self-describing refund or reversal bank codes produce those event hints.

## Comparing activity

For example, ask `get_transaction_breakdown` which merchants drove a change in project spending.

```json
{
  "date_from": "2026-10-01",
  "date_to": "2026-10-31",
  "previous_from": "2026-09-01",
  "previous_to": "2026-09-30",
  "flow_kind": "expense",
  "group_by": ["project", "merchant_key"],
  "order_by": "expense_increase",
  "limit": 10
}
```

Choose one or two distinct dimensions from the tool schema. The report defaults to `BOOK`. Use `status: "all"` for separate groups per status. Rankings are separate for each currency and status. `min_count` accepts groups reaching the threshold in either period. Sort by `expense`, `debit`, `credit`, `count`, `key`, `expense_increase` or `expense_decrease`. The last two require both previous dates. Calendar buckets use absolute dates, with weeks starting on Monday. Use `weekday` to compare days of the week across different dates.

`observed_in` distinguishes groups seen in both windows from groups seen in only one. An absent period is null and counts as zero only for calculating current minus previous. Check `comparison.overlapping` and `comparison.equal_length` before drawing conclusions. For breakdowns and recurring reports, repeat the same arguments with `next_offset` as `offset` until it is null. A breakdown page can contain fewer than 50 groups to fit the 16,000-byte budget. Restart from zero if data changes.

For whole-period comparisons, `compare_spending_periods` returns `exact_changes` by currency. Set `guard_monthly_change` to true to return a null monthly change when a baseline is missing or currencies differ. Older calls retain a numeric value for compatibility. Only use it when `baseline_comparison` is `comparable`.

## Local verification

`npm test` covers the shared classifier and actual MCP transport, scope enforcement, reconnect identity, duplicate and conflicting identity, protected events, whole-result totals, response size, and paging. `npm run smoke:mcp` uses the real SDK and validates published output schemas with synthetic bank data.

`npm run verify:storage` executes the application SQL against a private temporary PostgreSQL instance. It checks seed migration, preserved edits and deletions, one-off override isolation, conflicting evidence, durable broad coverage, encrypted connections, attempt guards, and reconnect races. It uses no production credentials.

Merge, deployment, production data acceptance, and a real reconnect remain separate from these local checks. The optional rules-management page is deferred.
