import { z } from "zod";

import { ECONOMIC_FLOWS } from "@/lib/analysis/classification";
import { dateRange } from "@/lib/banking/dates";
import {
  addDecimal, compareDecimal, formatDecimal, parseDecimal, TransactionInputError,
} from "@/lib/transactions";
import {
  classifiedTotals, exactTotals, matchingRows, readTransactionQuery, type QueryScope,
} from "./transaction-query";

export const dimensions = [
  "merchant_key", "category_key", "account_ref", "purpose", "project", "flow_kind",
  "matched_rule_id", "purpose_source", "classification_source", "confidence",
  "override_supported", "event_kind", "day", "week", "month", "quarter", "weekday",
] as const;
type Dimension = typeof dimensions[number];
type Row = ReturnType<typeof matchingRows>[number];
type Range = ReturnType<typeof dateRange>;

export const pageShape = {
  limit: z.number().int().min(1).max(50).default(50),
  offset: z.number().int().nonnegative().default(0),
};

export const breakdownOptions = z.object({
  group_by: z.array(z.enum(dimensions)).min(1).max(2)
    .describe("One or two distinct dimensions. Weeks start on Monday. Currency and bank status are always separate."),
  order_by: z.enum(["expense", "credit", "debit", "count", "key", "expense_increase", "expense_decrease"])
    .default("expense").describe("Descending within currency and status, except ascending key. Change rankings need both previous dates."),
  min_count: z.number().int().positive().default(1).describe("Minimum rows in either window."),
  previous_from: z.string().optional().describe("Optional comparison start YYYY-MM-DD. Pair with previous_to."),
  previous_to: z.string().optional().describe("Optional comparison end YYYY-MM-DD."),
  ...pageShape,
});

export function readBreakdown(raw: Record<string, unknown>, scope: QueryScope) {
  const parsed = breakdownOptions.safeParse(raw);
  if (!parsed.success) throw new TransactionInputError("Check group_by, order_by, min_count and paging.");
  const options = parsed.data;
  if (new Set(options.group_by).size !== options.group_by.length)
    throw new TransactionInputError("Choose distinct group_by dimensions.");
  const { previous_from: from, previous_to: to } = options;
  if ((from === undefined) !== (to === undefined) || (from === undefined && options.order_by.startsWith("expense_")))
    throw new TransactionInputError("Provide both previous_from and previous_to to compare periods.");
  const previous = from !== undefined && to !== undefined ? dateRange(from, to) : null;
  const filters = Object.fromEntries(Object.entries(raw).filter(([key]) => !Object.hasOwn(breakdownOptions.shape, key)));
  const { query } = readTransactionQuery(filters, scope, false);
  return { options, previous, query, current: dateRange(query.date_from, query.date_to) };
}

function dimensionValue(row: Row["row"], dimension: Dimension) {
  switch (dimension) {
    case "day": return row.date;
    case "month": return row.date.slice(0, 7);
    case "quarter": return row.date.slice(0, 4) + "-Q" + Math.ceil(Number(row.date.slice(5, 7)) / 3);
    case "weekday": return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(row.date).getUTCDay()];
    case "week": {
      const monday = new Date(row.date);
      monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
      return monday.toISOString().slice(0, 10);
    }
    default: return row[dimension];
  }
}

function difference(current = "0", previous = "0") {
  const before = parseDecimal(previous);
  return formatDecimal(addDecimal(parseDecimal(current), { ...before, coefficient: -before.coefficient }));
}

type Activity = { count: number; debit: string; credit: string; net: string } &
  Record<typeof ECONOMIC_FLOWS[number], string>;

function changes(current?: Activity | null, previous?: Activity | null) {
  return {
    count: (current?.count ?? 0) - (previous?.count ?? 0),
    debit: difference(current?.debit, previous?.debit),
    credit: difference(current?.credit, previous?.credit),
    net: difference(current?.net, previous?.net),
    ...Object.fromEntries(ECONOMIC_FLOWS.map((flow) => [flow, difference(current?.[flow], previous?.[flow])])),
  };
}

export function comparisonContext(current: Range, previous: Range) {
  const days = (range: Range) => 1 + (Date.parse(range.dateTo) - Date.parse(range.dateFrom)) / 86400000;
  return {
    overlapping: current.dateFrom <= previous.dateTo && previous.dateFrom <= current.dateTo,
    current_calendar_days: days(current),
    previous_calendar_days: days(previous),
    equal_length: days(current) === days(previous),
    interpretation: "Current minus previous for returned rows only. Missing groups count as zero for differences. Calendar buckets use absolute dates. Periods may overlap or differ in length.",
  };
}

type PeriodTotals = {
  totals: ReturnType<typeof exactTotals>;
  classified_totals: ReturnType<typeof classifiedTotals>;
};

export function periodChanges(current: PeriodTotals, previous: PeriodTotals) {
  function index(period: PeriodTotals) {
    const flows = new Map(period.classified_totals.map((row) => [row.currency, row]));
    return new Map(period.totals.map((row) => [row.currency, { ...row, ...flows.get(row.currency)! }]));
  }
  const after = index(current);
  const before = index(previous);
  return [...new Set([...after.keys(), ...before.keys()])].sort().map((currency) => ({
    currency, ...changes(after.get(currency), before.get(currency)),
  }));
}

function summarize(rows: Row[]) {
  if (!rows.length) return null;
  const dates = new Set(rows.map(({ row }) => row.date));
  let min = rows[0].money.magnitude;
  let max = min;
  for (const { money } of rows) {
    if (compareDecimal(money.magnitude, min) < 0) min = money.magnitude;
    if (compareDecimal(money.magnitude, max) > 0) max = money.magnitude;
  }
  // matchingRows uses descending bank date for non-paged queries.
  return {
    ...exactTotals(rows)[0], ...classifiedTotals(rows)[0],
    first_date: rows.at(-1)!.row.date,
    last_date: rows[0].row.date,
    active_days: dates.size,
    account_count: new Set(rows.map(({ row }) => row.account_ref)).size,
    merchant_count: new Set(rows.map(({ row }) => row.merchant_key)).size,
    min_magnitude: formatDecimal(min),
    max_magnitude: formatDecimal(max),
  };
}

export function breakdown(
  request: ReturnType<typeof readBreakdown>,
  currentRows: Row[],
  previousRows: Row[],
) {
  const { options, current, previous } = request;
  const groups = new Map<string, {
    key: Record<string, string | boolean | null>; currency: string; status: string;
    current: Row[]; previous: Row[];
  }>();
  function collect(rows: Row[], period: "current" | "previous") {
    for (const item of rows) {
      const { row } = item;
      const key = Object.fromEntries(options.group_by.map((name) => [name, dimensionValue(row, name)]));
      const { currency, status } = row;
      const id = JSON.stringify([currency, status, key]);
      if (!groups.has(id)) groups.set(id, { currency, status, key, current: [], previous: [] });
      groups.get(id)![period].push(item);
    }
  }
  collect(currentRows, "current");
  collect(previousRows, "previous");
  const results = [...groups.values()]
    .filter((group) => Math.max(group.current.length, group.previous.length) >= options.min_count)
    .map((group) => {
      const after = summarize(group.current);
      const before = summarize(group.previous);
      return {
        key: group.key, currency: group.currency, status: group.status,
        current: after,
        ...(previous && {
          previous: before, change: changes(after, before),
          observed_in: !before ? "current_only" : !after ? "previous_only" : "both",
        }),
      };
    });
  const order = options.order_by;
  function rank(item: typeof results[number]) {
    if (order === "key") return parseDecimal("0");
    if (order === "expense_increase" || order === "expense_decrease")
      return parseDecimal(difference(item.current?.expense, item.previous?.expense));
    return parseDecimal(String(item.current?.[order] ?? 0));
  }
  results.sort((a, b) => {
    const partition = a.currency.localeCompare(b.currency) || a.status.localeCompare(b.status);
    if (partition) return partition;
    const byRank = compareDecimal(rank(a), rank(b));
    const keyA = JSON.stringify(a.key);
    const keyB = JSON.stringify(b.key);
    return (order === "expense_decrease" ? byRank : -byRank) || (keyA < keyB ? -1 : keyA > keyB ? 1 : 0);
  });
  const { offset, limit } = options;
  return {
    date_from: current.dateFrom, date_to: current.dateTo,
    ...(previous && {
      previous_from: previous.dateFrom, previous_to: previous.dateTo,
      comparison: comparisonContext(current, previous),
    }),
    group_by: options.group_by,
    matched_groups: results.length,
    groups: results.slice(offset, offset + limit),
    next_offset: offset + limit < results.length ? offset + limit : null,
    scope: "Exact amounts for returned rows only. Currencies and statuses stay separate. Restart offsets if data changes.",
  };
}
