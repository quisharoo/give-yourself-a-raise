import assert from "node:assert/strict";
import test from "node:test";

import type { EnableBankingTransaction } from "@/lib/enable-banking/types";
import { breakdown, dimensions, readBreakdown } from "./breakdown";
import { matchingRows } from "./transaction-query";

const scope = { subject: "synthetic", sessionId: "private" };
function charge(name: string, date: string, amount: string, currency = "EUR", status = "BOOK"): EnableBankingTransaction {
  return {
    creditor: { name }, booking_date: date, status, credit_debit_indicator: "DBIT",
    transaction_amount: { amount, currency }, bank_transaction_code: { code: "CARD_PAYMENT" },
  };
}

const accounts = [
  { accountId: "private-a", balances: [], transactions: [
    charge("Amazon Prime", "2026-01-01", "2.50"),
    charge("Amazon Prime", "2026-01-04", "3.10"),
    charge("Amazon Prime", "2026-01-02", "9000000000000000.1", "USD"),
    charge("Amazon Prime", "2026-01-02", "300", "EUR", "PDNG"),
    charge("Coffee kiosk", "2026-01-05", "10.98"),
    charge("Amazon Prime", "2025-12-01", "2.00"),
    charge("Corner shop", "2025-12-31", "99.99"),
  ] },
  { accountId: "private-b", balances: [], transactions: [
    charge("Amazon Prime", "2026-01-04", "1.20"),
    { ...charge("Wages", "2026-01-06", "-23.42"), debtor: { name: "Wages" }, credit_debit_indicator: "CRDT" as const },
  ] },
];
const comparison = { previous_from: "2025-12-01", previous_to: "2025-12-31" };

function report(filters: Record<string, unknown> = {}) {
  const request = readBreakdown({
    date_from: "2026-01-01", date_to: "2026-01-31", group_by: ["merchant_key"], ...filters,
  }, scope);
  const { query, previous } = request;
  return breakdown(request, matchingRows(accounts, query, scope),
    previous ? matchingRows(accounts, { ...query, date_from: previous.dateFrom, date_to: previous.dateTo }, scope) : []);
}

test("all published dimensions conserve the selected rows, keeping status and currency separate", () => {
  for (const dimension of dimensions) {
    const { groups } = report({ status: "all", group_by: [dimension] });
    assert.ok(groups.every((g) => Object.hasOwn(g.key, dimension)), dimension);
    assert.equal(groups.reduce((sum, group) => sum + group.current!.count, 0), 7, dimension);
    assert.equal(groups.filter((g) => g.status === "PDNG")[0].current?.debit, "300");
    assert.equal(groups.find((g) => g.currency === "USD")?.current?.debit, "9000000000000000.1");
    assert.doesNotMatch(JSON.stringify(groups), /private-a|private-b/);
  }
});

test("merchant cross-tabs preserve exact amounts and distinct dates, accounts and merchants", () => {
  const { groups } = report({ group_by: ["merchant_key", "project"], min_count: 2 });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].key, { merchant_key: "amazon_prime", project: null });
  const result = groups[0].current!;
  assert.equal(result.debit, "6.80");
  assert.equal(result.net, "-6.80");
  assert.equal(result.expense, "6.80");
  assert.equal(result.first_date, "2026-01-01");
  assert.equal(result.last_date, "2026-01-04");
  assert.equal(result.active_days, 2);
  assert.equal(result.account_count, 2);
  assert.equal(result.merchant_count, 1);
  assert.equal(result.min_magnitude, "1.20");
  assert.equal(result.max_magnitude, "3.10");
});

test("calendar keys align the Monday week over New Year and use calendar quarters", () => {
  const keys = (key: string) => report({ group_by: [key], currency: "EUR", order_by: "key" })
    .groups.map((group) => group.key[key]);
  assert.deepEqual(keys("week"), ["2025-12-29", "2026-01-05"]);
  assert.deepEqual(keys("quarter"), ["2026-Q1"]);
  assert.deepEqual(keys("month"), ["2026-01"]);
  assert.deepEqual(keys("day"), ["2026-01-01", "2026-01-04", "2026-01-05", "2026-01-06"]);
  assert.deepEqual(keys("weekday"), ["Mon", "Sun", "Thu", "Tue"]);
});

test("rankings use the requested measure before paging", () => {
  for (const [order_by, expected] of [
    ["count", "amazon_prime"], ["credit", "wages"], ["expense", "coffee kiosk"], ["debit", "coffee kiosk"],
  ]) {
    const page = report({ order_by, limit: 1 });
    assert.equal(page.groups[0].key.merchant_key, expected);
    assert.equal(page.next_offset, 1);
    assert.equal(page.matched_groups, 4);
  }
});

test("differences include disappeared groups, preserve signs and flag unequal or overlapping ranges", () => {
  const { groups, comparison: context } = report({ ...comparison, order_by: "expense_decrease" });
  assert.equal(context?.overlapping, false);
  assert.equal(context?.equal_length, true);
  assert.equal(groups[0].observed_in, "previous_only");
  assert.equal(groups[0].current, null);
  assert.equal(groups[0].change?.net, "99.99");
  assert.equal(groups[0].change?.count, -1);
  const both = groups.find((g) => g.observed_in === "both")!;
  assert.equal(both.change?.debit, "4.80");
  const rising = report({ ...comparison, order_by: "expense_increase" }).groups[0];
  assert.equal(rising.observed_in, "current_only");
  assert.equal(rising.previous, null);
  assert.equal(rising.change?.debit, "10.98");
  const overlap = report({ ...comparison, previous_to: "2026-01-01" });
  assert.equal(overlap.comparison?.overlapping, true);
  assert.equal(overlap.comparison?.equal_length, false);
});
