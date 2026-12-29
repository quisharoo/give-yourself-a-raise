import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { sampleSpendingAnalysisFixture as sample } from "@/lib/analysis/fixtures";
import type { SpendingAnalysis } from "@/lib/analysis/types";
import { AnalysisPanel } from "./analysis-panel";

function render(analysis: SpendingAnalysis | null, source: "fixture" | "live" = "live") {
  return renderToStaticMarkup(createElement(AnalysisPanel, {
    bankCountries: [],
    expectedOrigin: "https://app.example",
    callbackUrl: null,
    initialAnalysis: analysis,
    initialSource: analysis ? source : null,
  }));
}

test("first paint while loading has an accessible status and no sample recommendations", () => {
  const html = render(null);
  assert.ok(html.includes('role="status"'));
  assert.ok(!html.includes(sample.topLevers[0].label));
});

test("sample analysis cannot imply a live bank read or offer a live refresh", () => {
  const html = render(sample, "fixture");
  assert.ok(html.includes("Sample analysis"));
  assert.ok(!html.includes("linked bank"));
  assert.ok(!html.includes("Refresh analysis"));
  for (const row of [...sample.habitMerchants, ...sample.subscriptions]) {
    assert.ok(html.includes(row.label), `Missing recurring merchant ${row.label}`);
  }
});

test("no baseline and an all-excluded baseline both suppress the target editor", () => {
  for (const baseline of [null, { ...sample.baseline!, discretionaryMonthlySpend: 0, raiseTarget: 0 }]) {
    const html = render({ ...sample, baseline, topLevers: [] });
    assert.ok(!html.includes("Percent target"));
    assert.ok(!html.includes("NaN"));
    assert.ok(html.includes("Unavailable"));
  }
});

test("live brief distinguishes pending exclusions from all unbooked rows", () => {
  const html = render({
    ...sample,
    debugCounts: {
      ...sample.debugCounts,
      excludedNonBookedTransactions: 12,
      statusCounts: { PDNG: 7, HOLD: 5 },
    },
  });
  assert.ok(html.includes("Pending transactions excluded · 7"));
  assert.ok(html.includes(">12</p>"));
  assert.ok(html.includes("GBP"));
  assert.ok(html.includes("Refresh analysis"));
});
