import assert from "node:assert/strict";
import test from "node:test";

import { dashboardDates, dateRange } from "./dates";

test("dashboard defaults use one UTC clock across year and daylight saving boundaries", () => {
  const now = Date.parse("2026-03-31T01:00:00+02:00");
  assert.deepEqual(dashboardDates(new URLSearchParams(), now), {
    dateFrom: "2025-12-30", dateTo: "2026-03-30",
  });
  assert.deepEqual(dashboardDates(new URLSearchParams({ dateFrom: " 2026-01-01 " }), now), {
    dateFrom: "2026-01-01", dateTo: "2026-03-30",
  });
});

test("same-day projections have a nonzero denominator", () => {
  assert.equal(dateRange("2024-02-29", "2024-02-29").windowDays, 1);
});

test("the full leap-year window is allowed", () => {
  assert.equal(dateRange("2024-01-01", "2025-01-01").windowDays, 366);
});
