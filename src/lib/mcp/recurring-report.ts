import { z } from "zod";

import type { detectRecurring } from "@/lib/analysis/recurring";
import {
  addDecimal, compareDecimal, formatDecimal, parseDecimal, TransactionInputError, validCalendarDate,
} from "@/lib/transactions";
import { pageShape } from "./breakdown";
import { confidenceSchema } from "./transaction-query";

type Stream = ReturnType<typeof detectRecurring>[number];
export const cadences = ["weekly", "fortnightly", "monthly", "quarterly", "annual"] as const;
export const chargeStates = ["stale_data", "insufficient_evidence", "overdue_not_observed", "expected"] as const;
const predictedDate = z.string().refine(validCalendarDate).optional();

export const recurringOptions = z.object({
  ...pageShape,
  merchant: z.string().trim().min(1).max(200).optional().describe("Literal text in the displayed merchant name, ignoring case."),
  cadence: z.enum([...cadences, "unknown"]).optional(),
  charge_state: z.enum(chargeStates).optional(),
  confidence: confidenceSchema.optional(),
  min_observations: z.number().int().positive().optional(),
  latest_change: z.enum(["increase", "decrease", "unchanged"]).optional()
    .describe("Compare the last two charges of a stream with supported cadence."),
  next_from: predictedDate.describe("Earliest predicted charge, inclusive YYYY-MM-DD. Independent of bank history dates."),
  next_to: predictedDate.describe("Latest predicted charge, inclusive YYYY-MM-DD."),
  sort: z.enum(["merchant", "next_due", "recent", "largest"]).default("merchant")
    .describe("Next due puts unknown dates last. Largest ranks within each currency."),
  include_merchant_changes: z.boolean().default(true)
    .describe("Cross-account observations have no cadence. Only merchant and financial filters apply to this separate list."),
});

export function readRecurringOptions(raw: Record<string, unknown>) {
  const result = recurringOptions.safeParse(raw);
  if (!result.success)
    throw new TransactionInputError("Check recurring filters, calendar dates, limit (1–50) and nonnegative offset.");
  const { next_from, next_to } = result.data;
  if (next_from && next_to && next_from > next_to)
    throw new TransactionInputError("next_from must be on or before next_to.");
  return result.data;
}

export function matchesMerchant(merchant: string, filter?: string) {
  return !filter || merchant.toLowerCase().includes(filter.toLowerCase());
}

function latestChange(row: Stream) {
  if (!row.cadence || row.previous_amount_decimal === null) return null;
  const difference = compareDecimal(parseDecimal(row.last_amount_decimal), parseDecimal(row.previous_amount_decimal));
  return difference > 0 ? "increase" : difference < 0 ? "decrease" : "unchanged";
}

function cadenceTotals(rows: Stream[]) {
  const totals = new Map<string, { currency: string; cadence: string; count: number; total: ReturnType<typeof parseDecimal> }>();
  for (const row of rows) {
    if (!row.cadence) continue;
    const key = row.currency + row.cadence;
    const group = totals.get(key) ?? {
      currency: row.currency, cadence: row.cadence, count: 0, total: parseDecimal("0"),
    };
    group.total = addDecimal(group.total, parseDecimal(row.last_amount_decimal));
    group.count++;
    totals.set(key, group);
  }
  return [...totals.values()].map(({ total, ...group }) => ({
    ...group, sum_last_amounts_decimal: formatDecimal(total),
  }));
}

export function recurringReport(rows: Stream[], options: z.infer<typeof recurringOptions>, now: number) {
  const today = new Date(now).toISOString().slice(0, 10);
  const matches = rows.filter((row) =>
    matchesMerchant(row.merchant, options.merchant) &&
    (!options.cadence || (row.cadence ?? "unknown") === options.cadence) &&
    (!options.charge_state || row.charge_state === options.charge_state) &&
    (!options.confidence || row.confidence === options.confidence) &&
    (!options.min_observations || row.observation_count >= options.min_observations) &&
    (!options.latest_change || latestChange(row) === options.latest_change) &&
    (!options.next_from || (row.next_expected_date && row.next_expected_date >= options.next_from)) &&
    (!options.next_to || (row.next_expected_date && row.next_expected_date <= options.next_to)),
  );
  if (options.sort !== "merchant") matches.sort((a, b) => {
    switch (options.sort) {
      case "next_due": return (a.next_expected_date ?? "9999-99-99").localeCompare(b.next_expected_date ?? "9999-99-99");
      case "recent": return b.last_charge_date.localeCompare(a.last_charge_date);
      default: return a.currency.localeCompare(b.currency) ||
        compareDecimal(parseDecimal(b.last_amount_decimal), parseDecimal(a.last_amount_decimal));
    }
  });
  const end = options.offset + options.limit;
  return {
    evaluated_on: today,
    cadence_totals: cadenceTotals(matches),
    matched_count: matches.length,
    next_offset: end < matches.length ? end : null,
    recurring: matches.slice(options.offset, end).map((row) => ({
      ...row,
      latest_change: latestChange(row),
      amount_changes_truncated: row.amount_change_count > row.amount_changes.length,
      days_until_expected: row.next_expected_date
        ? (Date.parse(row.next_expected_date) - Date.parse(today)) / 86400000 : null,
    })),
  };
}
