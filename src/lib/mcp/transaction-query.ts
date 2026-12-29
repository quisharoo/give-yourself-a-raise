import { dateRange, defaultDateRange } from "@/lib/banking/dates";
import { stableRef } from "@/lib/transactions-identity";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import {
  normalizeAccountTransactions,
  PURPOSE_SOURCES,
  financialRuleSchema,
  financialFilterShape,
  matchesFinancialFilter,
  type ClassificationInput,
} from "@/lib/analysis/classification";
import { CATEGORY_LABELS } from "@/lib/analysis/rules";
import type {
  EnableBankingAccountSnapshot,
  EnableBankingSession,
} from "@/lib/enable-banking/types";
import {
  addDecimal,
  compareDecimal,
  formatDecimal,
  parseDecimal,
  transactionMoney,
  TransactionInputError,
  validCalendarDate,
  type Decimal,
  BANK_TRANSACTION_STATUSES,
  transactionStatus,
  transactionEventKind,
} from "@/lib/transactions";

const amountFilter = z.union([
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/)
    .max(256),
  z.number().finite().nonnegative(),
]);
const statusSchema = z.enum([...BANK_TRANSACTION_STATUSES, "UNKNOWN", "all"]);
export const accountRefsSchema = z.array(financialRuleSchema.shape.account_ref.unwrap()).min(1).max(100);
export const confidenceSchema = z.enum(["high", "medium", "low"]);
export const sourceSchema = z.enum(["transaction_override", "user_rule", "family", "heuristic", "rule"]);
export const eventSchema = z.enum(["unknown", "refund", "reversal"]);
const sortSchema = z.enum(["newest", "oldest", "largest", "smallest"]);
export const selectionShape = {
  direction: z.enum(["debit", "credit"]).optional().describe("Bank direction, independent of amount sign or economic flow."),
  merchant_key: financialRuleSchema.shape.merchant_key.describe("Exact canonical key from a full transaction or merchant breakdown."),
  exclude_merchant: z.string().trim().min(1).max(200).optional().describe("Exclude this literal substring in merchant or descriptor, ignoring case."),
  purpose_source: z.enum(PURPOSE_SOURCES).optional(),
  classification_source: sourceSchema.optional(),
  confidence: confidenceSchema.optional().describe("Category confidence, independent of label provenance."),
  matched_rule_id: financialRuleSchema.shape.id.optional().describe("Includes matches masked by a one-off override."),
  event_kind: eventSchema.optional().describe("Self-describing bank events only."),
  override_supported: z.boolean().optional(),
  has_project: z.boolean().optional(),
  zero_amount: z.boolean().optional(),
  week_part: z.enum(["weekday", "weekend"]).optional().describe("Saturday and Sunday are weekends on the bank date."),
};
const queryShape = {
  ...selectionShape,
  ...financialFilterShape,
  status: statusSchema.optional(),
  account_refs: accountRefsSchema.optional(),
  category: z.string().trim().min(1).max(100).optional(),
  date_from: z.string().optional(),
  date_to: z.string().optional(),
  max_amount: amountFilter.optional(),
  merchant: z.string().trim().min(1).max(200).optional(),
  min_amount: amountFilter.optional(),
};
export const transactionQuerySchema = z.object(queryShape).strict();
export const transactionPageSchema = z
  .object({
    ...queryShape,
    sort: sortSchema.optional().describe("Newest first by default. Amount sorts use absolute values within each currency."),
    detail: z.enum(["compact", "full"]).optional(),
    cursor: z.string().max(12000).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

const resolvedQuerySchema = z
  .object({
    ...selectionShape,
    sort: sortSchema.optional(),
    purpose: financialFilterShape.purpose,
    project: financialFilterShape.project,
    flow_kind: financialFilterShape.flow_kind,
    currency: financialFilterShape.currency,
    status: statusSchema,
    account_refs: z.array(z.string()),
    category: z.string().nullable(),
    date_from: z.string(),
    date_to: z.string(),
    max_amount: z.string().nullable(),
    merchant: z.string().nullable(),
    min_amount: z.string().nullable(),
  })
  .strict();
export type TransactionQuery = z.infer<typeof resolvedQuerySchema>;
export interface QueryScope {
  subject: string;
  sessionId: string;
  accountIdentities?: Record<string, string>;
  accountAliases?: Record<string, string[]>;
}
const cursorSchema = z
  .object({
    version: z.literal(1),
    query: resolvedQuerySchema,
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    offset: z.number().int().positive(),
    expires: z.number().int(),
  })
  .strict();
type Cursor = z.infer<typeof cursorSchema>;

function sign(scope: QueryScope, purpose: string, value: string) {
  return createHmac("sha256", scope.sessionId)
    .update(JSON.stringify([purpose, scope.subject, value]))
    .digest("base64url");
}

export function accountRef(scope: QueryScope, accountId: string) {
  const identity = scope.accountIdentities?.[accountId];
  return identity
    ? stableRef(scope.subject, "acc", identity)
    : `acc_${sign(scope, "account-ref-v1", accountId)}`;
}

export function selectAccounts(
  session: EnableBankingSession,
  scope: QueryScope,
  refs: string[] = [],
) {
  const accounts = session.accounts.map((account) =>
    typeof account === "string" ? { uid: account } : account,
  );
  const selected = new Set<string>();
  for (const ref of refs) {
    const matches = accounts.filter((account) =>
      accountRef(scope, account.uid) === ref || scope.accountAliases?.[account.uid]?.includes(ref),
    );
    if (matches.length !== 1)
      throw new TransactionInputError(
        "Unknown account reference for this connection or the reference is ambiguous. Refresh get_account_summary.",
      );
    selected.add(matches[0].uid);
  }
  return accounts.filter((account) => refs.length === 0 || selected.has(account.uid));
}

function filterAmount(value: string | number | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value === "string") return formatDecimal(parseDecimal(value));
  const [digits, exponent] = String(value).split("e");
  if (!exponent) return digits;
  const [integer, fraction = ""] = digits.split(".");
  const scale = fraction.length - Number(exponent);
  return formatDecimal({
    coefficient:
      BigInt(integer + fraction) * BigInt(10) ** BigInt(Math.max(0, -scale)),
    scale: Math.max(0, scale),
  });
}

export function readTransactionQuery(
  raw: Record<string, unknown>,
  scope: QueryScope,
  paging: boolean,
  now = Date.now(),
) {
  const parsed = (
    paging ? transactionPageSchema : transactionQuerySchema
  ).safeParse(raw);
  if (!parsed.success)
    throw new TransactionInputError(
      "Invalid transaction filters. Check dates, account_refs, amount bounds and page limit.",
    );
  const cursor =
    "cursor" in parsed.data && typeof parsed.data.cursor === "string"
      ? decodeCursor(parsed.data.cursor, scope, now)
      : undefined;
  const defaults = cursor?.query ?? defaultDateRange(30, now);
  const values = { ...defaults, ...parsed.data };
  const selected = z.object({ ...selectionShape, sort: sortSchema.optional() }).parse(values);
  const query: TransactionQuery = {
    ...selected,
    ...(values.purpose ? { purpose: values.purpose } : {}),
    ...(values.project ? { project: values.project } : {}),
    ...(values.flow_kind ? { flow_kind: values.flow_kind } : {}),
    ...(values.currency ? { currency: values.currency } : {}),
    status: values.status ?? "BOOK",
    account_refs: [...new Set(values.account_refs ?? [])].sort(),
    category: values.category ?? null,
    date_from: values.date_from,
    date_to: values.date_to,
    max_amount: filterAmount(values.max_amount ?? undefined),
    merchant: values.merchant?.toLowerCase() ?? null,
    min_amount: filterAmount(values.min_amount ?? undefined),
  };
  dateRange(query.date_from, query.date_to);
  if (
    query.min_amount !== null &&
    query.max_amount !== null &&
    compareDecimal(
      parseDecimal(query.min_amount),
      parseDecimal(query.max_amount),
    ) > 0
  )
    throw new TransactionInputError("min_amount must not exceed max_amount.");
  if (cursor && JSON.stringify(query) !== JSON.stringify(cursor.query))
    throw new TransactionInputError(
      "Cursor filters differ. Restart the search to change filters.",
    );
  return {
    query,
    cursor,
    detail:
      "detail" in parsed.data && parsed.data.detail === "full"
        ? "full"
        : "compact",
    limit:
      "limit" in parsed.data && typeof parsed.data.limit === "number"
        ? parsed.data.limit
        : 50,
  };
}

function decodeCursor(value: string, scope: QueryScope, now: number): Cursor {
  const [encoded, signature, extra] = value.split(".");
  const expected = sign(scope, "transaction-cursor-v1", encoded);
  if (
    extra ||
    !signature ||
    signature.length !== expected.length ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  )
    throw new TransactionInputError("Invalid cursor. Restart the search.");
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new TransactionInputError("Invalid cursor. Restart the search.");
  }
  const parsed = cursorSchema.safeParse(payload);
  if (!parsed.success || parsed.data.expires <= now)
    throw new TransactionInputError(
      "Cursor expired or invalid. Restart the search.",
    );
  return parsed.data;
}

export function matchingRows(
  accounts: EnableBankingAccountSnapshot[],
  query: TransactionQuery,
  scope: QueryScope,
  rules: ClassificationInput = [],
) {
  const minimum = query.min_amount === null ? null : parseDecimal(query.min_amount);
  const maximum = query.max_amount === null ? null : parseDecimal(query.max_amount);
  const excluded = query.exclude_merchant?.toLowerCase();
  return accounts
    .flatMap((account) =>
      normalizeAccountTransactions(
        {
          ...account,
          classificationAccountRef: accountRef(scope, account.accountId),
        },
        rules,
      ).map((classified) => {
        const transaction = classified.transaction;
        const money = transactionMoney(transaction);
        if (!validCalendarDate(classified.date))
          throw new TransactionInputError(
            "The bank returned an invalid transaction date.",
          );
        const row = {
          date: classified.date,
          currency: classified.currency,
          merchant: classified.merchant,
          merchant_key: classified.merchantKey,
          direction: transaction.credit_debit_indicator === "DBIT" ? "debit" : "credit",
          category_key: classified.classification.categoryKey,
          category_label:
            CATEGORY_LABELS[classified.classification.categoryKey],
          flow_kind: classified.economicFlow,
          purpose: classified.purpose,
          purpose_source: classified.purposeSource,
          project: classified.project,
          classification_source: classified.matchedOverride
            ? "transaction_override"
            : classified.matchedRuleId
              ? "user_rule"
              : classified.classification.source,
          classification_reason: classified.matchedOverride
            ? "Matched a persisted one-off transaction override."
            : classified.matchedRuleId
              ? "Matched a persisted user classification rule."
              : classified.classification.reason,
          confidence: classified.classification.confidence,
          matched_rule_id: classified.matchedRuleId,
          raw_descriptor: classified.rawDescriptor,
          status: transactionStatus(transaction.status),
          zero_amount: money.magnitude.coefficient === BigInt(0),
          event_kind: transactionEventKind(transaction.bank_transaction_code),
          amount_decimal: formatDecimal(money.signed),
          provider_amount_decimal: transaction.transaction_amount.amount,
          account_ref: accountRef(scope, account.accountId),
          override_supported: classified.overrideSupported,
          override_reason: classified.overrideReason,
        };
        const identity = JSON.stringify([classified.sourceKey]);
        return { row, money, identity, classified };
      }),
    )
    .filter(
      ({ row, money, classified }) =>
        (!query.direction || row.direction === query.direction) &&
        (!query.merchant_key || row.merchant_key === query.merchant_key) &&
        (!query.purpose_source || row.purpose_source === query.purpose_source) &&
        (!query.classification_source || row.classification_source === query.classification_source) &&
        (!query.confidence || row.confidence === query.confidence) &&
        (!query.matched_rule_id || row.matched_rule_id === query.matched_rule_id) &&
        (!query.event_kind || row.event_kind === query.event_kind) &&
        (query.override_supported === undefined || row.override_supported === query.override_supported) &&
        (query.has_project === undefined || (row.project !== null) === query.has_project) &&
        (query.zero_amount === undefined || row.zero_amount === query.zero_amount) &&
        (!query.week_part || [0, 6].includes(new Date(row.date).getUTCDay()) === (query.week_part === "weekend")) &&
        (!excluded || (!row.merchant.toLowerCase().includes(excluded) && !row.raw_descriptor.toLowerCase().includes(excluded))) &&
        matchesFinancialFilter(classified, query) &&
        (query.status === "all" || row.status === query.status) &&
        row.date >= query.date_from &&
        row.date <= query.date_to &&
        (!query.category || row.category_key === query.category) &&
        (!query.merchant ||
          row.merchant.toLowerCase().includes(query.merchant) ||
          row.raw_descriptor.toLowerCase().includes(query.merchant)) &&
        (!minimum || compareDecimal(money.magnitude, minimum) >= 0) &&
        (!maximum || compareDecimal(money.magnitude, maximum) <= 0),
    )
    .sort((a, b) => {
      if (query.sort === "largest" || query.sort === "smallest") {
        const amount = compareDecimal(a.money.magnitude, b.money.magnitude);
        const order = compareText(a.row.currency, b.row.currency) ||
          (query.sort === "largest" ? -amount : amount);
        if (order) return order;
      }
      const date = compareText(a.row.date, b.row.date);
      return (query.sort === "oldest" ? date : -date) || compareText(a.identity, b.identity);
    });
}

export function queryTransactions(
  accounts: EnableBankingAccountSnapshot[],
  query: TransactionQuery,
  scope: QueryScope,
  rules: ClassificationInput = [],
) {
  const rows = matchingRows(accounts, query, scope, rules);
  const occurrences = new Map<string, number>();
  const transactions = rows.map(({ row, identity, classified }) => {
    const occurrence = (occurrences.get(identity) ?? 0) + 1;
    occurrences.set(identity, occurrence);
    return {
      ...row,
      transaction_ref:
        classified.transactionRef ??
        `txn_${sign(scope, "transaction-ref-v1", JSON.stringify([identity, occurrence]))}`,
    };
  });
  return {
    transactions,
    fingerprint: createHash("sha256")
      .update(
        JSON.stringify([
          "rules" in rules
            ? rules
            : [...rules].sort((a, b) => a.id.localeCompare(b.id)),
          transactions,
        ]),
      )
      .digest("hex"),
    summary: transactionTotals(rows, query),
  };
}

// Aggregate reads have no cursor and need neither synthetic transaction
// references nor a serialized copy of the complete result for a fingerprint.
export function transactionTotals(rows: ReturnType<typeof matchingRows>, query: TransactionQuery) {
  return {
    date_from: query.date_from,
    date_to: query.date_to,
    matched_count: rows.length,
    status: query.status,
    totals_scope:
      "Exact totals of all matching bank-returned rows before pagination, by currency. Bank history completeness and card balance reconciliation are not guaranteed.",
    totals: exactTotals(rows),
    classified_totals: classifiedTotals(rows),
    status_counts: Object.fromEntries(
      [...BANK_TRANSACTION_STATUSES, "UNKNOWN"].map((status) => [
        status,
        rows.filter(({ row }) => row.status === status).length,
      ]),
    ),
    ...(query.status === "all"
      ? {
          totals_by_status: Object.fromEntries(
            [...BANK_TRANSACTION_STATUSES, "UNKNOWN"].map((status) => [
              status,
              exactTotals(rows.filter(({ row }) => row.status === status)),
            ]),
          ),
        }
      : {}),
  };
}

type MoneyRow = {
  row: { currency: string };
  money: ReturnType<typeof transactionMoney>;
};
export function exactTotals(rows: MoneyRow[]) {
  const currencies = new Map<
    string,
    { debit: Decimal; credit: Decimal; net: Decimal; count: number }
  >();
  for (const { row, money } of rows) {
    const current = currencies.get(row.currency) ?? {
      debit: parseDecimal("0"),
      credit: parseDecimal("0"),
      net: parseDecimal("0"),
      count: 0,
    };
    if (money.signed.coefficient < BigInt(0))
      current.debit = addDecimal(current.debit, money.magnitude);
    else current.credit = addDecimal(current.credit, money.magnitude);
    current.net = addDecimal(current.net, money.signed);
    current.count++;
    currencies.set(row.currency, current);
  }
  return [...currencies]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, total]) => ({
      currency,
      count: total.count,
      debit: formatDecimal(total.debit),
      credit: formatDecimal(total.credit),
      net: formatDecimal(total.net),
    }));
}

export function classifiedTotals(
  rows: Array<MoneyRow & { row: MoneyRow["row"] & { flow_kind: string } }>,
) {
  return [...new Set(rows.map(({ row }) => row.currency))]
    .sort()
    .map((currency) => {
      const same = rows.filter(({ row }) => row.currency === currency);
      function sum(flow: string) {
        return formatDecimal(
          same
            .filter(({ row }) => row.flow_kind === flow)
            .reduce(
              (total, { money }) => addDecimal(total, money.magnitude),
              parseDecimal("0"),
            ),
        );
      }
      return {
        currency,
        expense: sum("expense"),
        income: sum("income"),
        revenue: sum("revenue"),
        refund: sum("refund"),
        transfer: sum("transfer"),
        unknown: sum("unknown"),
      };
    });
}

export function transactionResult(
  result: ReturnType<typeof queryTransactions>,
  request: ReturnType<typeof readTransactionQuery>,
  scope: QueryScope,
  paging: boolean,
  now = Date.now(),
) {
  const { cursor } = request;
  if (cursor && cursor.fingerprint !== result.fingerprint)
    throw new TransactionInputError(
      "Bank transactions changed. Restart the search to avoid missing or repeating rows.",
    );
  return {
    ...result.summary,
    ...(paging ? transactionPage(result, request, scope, now) : {}),
  };
}

function transactionPage(
  result: ReturnType<typeof queryTransactions>,
  request: ReturnType<typeof readTransactionQuery>,
  scope: QueryScope,
  now: number,
) {
  const { query, cursor, limit } = request;
  const offset = cursor?.offset ?? 0;
  const requestedEnd = Math.min(offset + limit, result.transactions.length);
  const candidates = result.transactions
    .slice(offset, requestedEnd)
    .map((row) => ({
      transaction_ref: row.transaction_ref,
      account_ref: row.account_ref,
      override_supported: row.override_supported,
      override_reason: row.override_reason,
      date: row.date,
      amount_decimal: row.amount_decimal,
      currency: row.currency,
      merchant: row.merchant,
      status: row.status,
      category_key: row.category_key,
      flow_kind: row.flow_kind,
      purpose: row.purpose,
      purpose_source: row.purpose_source,
      project: row.project,
      ...(request.detail === "full"
        ? {
            merchant_key: row.merchant_key,
            direction: row.direction,
            raw_descriptor: row.raw_descriptor,
            provider_amount_decimal: row.provider_amount_decimal,
            category_label: row.category_label,
            confidence: row.confidence,
            matched_rule_id: row.matched_rule_id,
            classification_source: row.classification_source,
            classification_reason: row.classification_reason,
            event_kind: row.event_kind,
            zero_amount: row.zero_amount,
          }
        : {}),
    }));
  const transactions: typeof candidates = [];
  let pageBytes = 2;
  for (const row of candidates) {
    const bytes =
      Buffer.byteLength(JSON.stringify(row)) + (transactions.length ? 1 : 0);
    if (pageBytes + bytes > 12_000 && transactions.length) break;
    transactions.push(row);
    pageBytes += bytes;
  }
  const end = offset + transactions.length;
  const payload: Cursor = {
    version: 1,
    query,
    fingerprint: result.fingerprint,
    offset: end,
    expires: cursor?.expires ?? now + 15 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return {
    transactions,
    page_offset: offset,
    remaining_count: result.transactions.length - end,
    cursor_expires_at: end < result.transactions.length ? new Date(payload.expires).toISOString() : null,
    page_limited_by_size: end < requestedEnd,
    next_cursor: end < result.transactions.length
      ? `${encoded}.${sign(scope, "transaction-cursor-v1", encoded)}`
      : null,
    truncated: end < result.transactions.length,
  };
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}
