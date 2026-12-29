import { z } from "zod";

import {
  financialRuleSchema, financialFilterShape, normalizeAccountTransactions, transactionOverrideSchema,
  type ClassificationSnapshot, type NormalizedTransaction,
} from "@/lib/analysis/classification";
import type { EnableBankingAccountSnapshot } from "@/lib/enable-banking/types";
import { TransactionInputError, transactionMoney, transactionStatus } from "@/lib/transactions";
import { accountRefsSchema, exactTotals } from "./transaction-query";

const { purpose, project, flow_kind } = financialFilterShape;
export const ruleSearchSchema = z.object({
  purpose, project, flow_kind,
  kind: z.enum(["rules", "overrides", "all"]).optional(),
  id: financialRuleSchema.shape.id.optional(),
  merchant: z.string().trim().min(1).max(200).optional().describe("Literal substring in the stored merchant key or text."),
  transaction_ref: transactionOverrideSchema.shape.transaction_ref.optional(),
}).strict();

export function searchRules(snapshot: ClassificationSnapshot, raw: Record<string, unknown>) {
  const parsed = ruleSearchSchema.safeParse(raw);
  if (!parsed.success) throw new TransactionInputError("Check rule or override filters.");
  const filter = parsed.data;
  const rulesOnly = filter.kind === "rules" || filter.id || filter.merchant;
  const overridesOnly = filter.kind === "overrides" || filter.transaction_ref;
  if (rulesOnly && overridesOnly) throw new TransactionInputError("Use either rule or override selectors in one request.");
  function matches(row: z.infer<typeof transactionOverrideSchema> | z.infer<typeof financialRuleSchema>) {
    return (!filter.purpose || row.purpose === filter.purpose) &&
      (!filter.project || row.project === filter.project) &&
      (!filter.flow_kind || row.flow_kind === filter.flow_kind);
  }
  const term = filter.merchant?.toLowerCase();
  return {
    rules: overridesOnly ? [] : snapshot.rules.filter((rule) =>
      matches(rule) && (!filter.id || filter.id === rule.id) &&
      (!term || [rule.merchant_key, rule.merchant_text].some((value) => value?.toLowerCase().includes(term)))),
    overrides: rulesOnly ? [] : snapshot.overrides.filter((row) =>
      matches(row) && (!filter.transaction_ref || filter.transaction_ref === row.transaction_ref)),
  };
}

export const previewSchema = z.object({
  rule: financialRuleSchema.optional().describe("Complete proposed rule. An existing id simulates replacement."),
  delete_rule_id: financialRuleSchema.shape.id.optional().describe("Simulate removal instead of supplying rule."),
  account_refs: accountRefsSchema.optional(),
  date_from: z.string().optional(), date_to: z.string().optional(),
  example_limit: z.number().int().min(0).max(10).default(5),
}).strict();

export function preparePreview(raw: Record<string, unknown>, snapshot: ClassificationSnapshot) {
  const parsed = previewSchema.safeParse(raw);
  if (!parsed.success || Boolean(parsed.data.rule) === Boolean(parsed.data.delete_rule_id))
    throw new TransactionInputError("Provide one complete rule or delete_rule_id, a date window and up to 10 examples.");
  const { rule, delete_rule_id, example_limit } = parsed.data;
  const id = rule?.id ?? delete_rule_id!;
  const rules = snapshot.rules.filter((existing) => existing.id !== id);
  const exists = rules.length !== snapshot.rules.length;
  if (!rule && !exists) throw new TransactionInputError("Unknown rule id. Check list_classification_rules.");
  if (rule) rules.push(rule);
  return {
    id, operation: rule ? (exists ? "replace" : "create") : "delete",
    proposed: { ...snapshot, rules }, example_limit,
  };
}

function labels(row: NormalizedTransaction) {
  return {
    purpose: row.purpose, project: row.project, flow_kind: row.economicFlow,
    purpose_source: row.purposeSource, matched_rule_id: row.matchedRuleId,
  };
}

export function previewImpact(
  accounts: EnableBankingAccountSnapshot[],
  snapshot: ClassificationSnapshot,
  preview: ReturnType<typeof preparePreview>,
) {
  const counts = {
    evaluated: 0, matched_before: 0, matched_after: 0, overridden_matches: 0,
    purpose_changes: 0, project_changes: 0, flow_changes: 0, provenance_only: 0,
  };
  const affected = [];
  const examples = [];
  for (const account of accounts) {
    // Normalize the entire account in the same order twice. Filtering first
    // would lose duplicate identity evidence used for one-off overrides.
    const before = normalizeAccountTransactions(account, snapshot);
    const after = normalizeAccountTransactions(account, preview.proposed);
    for (const [index, row] of before.entries()) {
      if (transactionStatus(row.transaction.status) !== "BOOK") continue;
      const next = after[index];
      counts.evaluated++;
      if (row.matchedRuleId === preview.id) counts.matched_before++;
      if (next.matchedRuleId === preview.id) counts.matched_after++;
      if (row.matchedOverride && (row.matchedRuleId === preview.id || next.matchedRuleId === preview.id))
        counts.overridden_matches++;
      const purposeChanged = row.purpose !== next.purpose;
      const projectChanged = row.project !== next.project;
      const flowChanged = row.economicFlow !== next.economicFlow;
      if (purposeChanged) counts.purpose_changes++;
      if (projectChanged) counts.project_changes++;
      if (flowChanged) counts.flow_changes++;
      if (!purposeChanged && !projectChanged && !flowChanged) {
        if (row.matchedRuleId !== next.matchedRuleId || row.purposeSource !== next.purposeSource)
          counts.provenance_only++;
        continue;
      }
      affected.push({ row, money: transactionMoney(row.transaction) });
      if (examples.length < preview.example_limit) examples.push({
        date: row.date, merchant: row.merchant, currency: row.currency, amount_decimal: row.amountDecimal,
        before: labels(row), after: labels(next),
      });
    }
  }
  return {
    operation: preview.operation, rule_id: preview.id, ...counts,
    changed_count: affected.length, affected_totals: exactTotals(affected), examples,
    scope: "Simulation on returned BOOK rows. Counts can overlap. Totals include each changed row once and exclude provenance-only changes. No classification labels were saved.",
  };
}
