import assert from "node:assert/strict";
import test from "node:test";

import { sampleSpendingAnalysisFixture } from "./fixtures.ts";

import {
  recoveryPlan,
  getDominantCurrency,
  cashPresets, formatGeneratedAt, formatPercent, parseTarget,
  getFilteredTransactionShare,
} from "./presentation.ts";

test("getDominantCurrency prefers the baseline currency", () => {
  assert.equal(getDominantCurrency(sampleSpendingAnalysisFixture), "EUR");
});

test("getDominantCurrency falls back to currency summary and default", () => {
  assert.equal(
    getDominantCurrency({
      ...sampleSpendingAnalysisFixture,
      baseline: null,
      currencySummary: {
        otherCurrencies: [],
        primaryCurrency: "GBP",
      },
    }),
    "GBP",
  );

  assert.equal(
    getDominantCurrency({
      ...sampleSpendingAnalysisFixture,
      baseline: null,
      currencySummary: {
        otherCurrencies: [],
        primaryCurrency: null,
      },
    }),
    "EUR",
  );
});

test("getFilteredTransactionShare computes the excluded ratio", () => {
  assert.equal(
    getFilteredTransactionShare(sampleSpendingAnalysisFixture.debugCounts),
    (252 + 14 + 6) / 592,
  );
});

test("recoveryPlan returns the first action count that clears the target", () => {
  assert.equal(recoveryPlan(sampleSpendingAnalysisFixture.topLevers, 122).actions, 1);
  assert.equal(recoveryPlan(sampleSpendingAnalysisFixture.topLevers, 200).actions, 2);
  assert.equal(recoveryPlan(sampleSpendingAnalysisFixture.topLevers, 1000).actions, 0);
  assert.equal(recoveryPlan(sampleSpendingAnalysisFixture.topLevers, 0).actions, 0);
});

test("cash drafts can be incomplete without becoming a different amount", () => {
  for (const draft of ["", "2", "-25", "2,5", "1e2", "25.5", "5001", "25 EUR"]) {
    assert.equal(parseTarget(draft, "amount"), null);
  }
  assert.equal(parseTarget("25", "amount"), 25);
  assert.equal(parseTarget("5000", "amount"), 5000);
});

test("percent targets use their own inclusive bounds", () => {
  assert.equal(parseTarget("0", "percentage"), null);
  assert.equal(parseTarget("1", "percentage"), 1);
  assert.equal(parseTarget("50", "percentage"), 50);
  assert.equal(parseTarget("51", "percentage"), null);
});

test("cash presets stay distinct and selectable at the limits", () => {
  assert.deepEqual(cashPresets(25), [25, 38]);
  assert.deepEqual(cashPresets(5000), [2500, 5000]);
  assert.deepEqual(cashPresets(245), [123, 245, 368]);
});

test("a one-cent shortfall never displays as full coverage", () => {
  assert.equal(formatPercent(244.99 / 245), ">99%");
  assert.equal(formatPercent(1), "100%");
  assert.equal(formatPercent(0.001), "<1%");
  assert.equal(formatPercent(0), "0%");
});

test("generation dates include an explicit year and UTC zone across midnight", () => {
  const date = formatGeneratedAt("2026-01-01T01:00:00+02:00");
  assert.match(date, /2025/);
  assert.match(date, /23:00/);
  assert.match(date, /UTC|GMT/);
  assert.equal(formatGeneratedAt("bad"), "unknown");
});

test("cent rounding preserves a target reached by several actions", () => {
  const levers = [4.10, 11.95, 8.95].map((estimatedHalfCutImpact) => ({
    ...sampleSpendingAnalysisFixture.topLevers[0], estimatedHalfCutImpact,
  }));
  assert.deepEqual(recoveryPlan(levers, 25), { actions: 3, total: 25, remaining: 0, coverage: 1 });
  assert.equal(recoveryPlan(levers, 25.01).remaining, 0.01);
  assert.equal(recoveryPlan(levers, 25.01).actions, 0);
});

test("an empty statement has no filtered share", () => {
  assert.equal(getFilteredTransactionShare({
    ...sampleSpendingAnalysisFixture.debugCounts, totalTransactions: 0,
  }), 0);
});
