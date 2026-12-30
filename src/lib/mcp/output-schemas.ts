import { dimensions } from "./breakdown";
import { cadences, chargeStates } from "./recurring-report";
import { confidenceSchema, eventSchema, sourceSchema } from "./transaction-query";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ECONOMIC_FLOWS,
  PURPOSES,
  PURPOSE_SOURCES,
  financialRuleSchema,
  transactionOverrideSchema,
} from "@/lib/analysis/classification";
import { CATEGORY_LABELS } from "@/lib/analysis/rules";
import { BANK_TRANSACTION_STATUSES } from "@/lib/transactions";
import { ACCOUNT_REF_STABILITIES } from "@/lib/enable-banking/types";

type Schema = Record<string, unknown>;
const string = { type: "string" };
const number = { type: "number", description: "Numeric analysis estimate, not an exact booked amount." };
const count = { type: "integer", minimum: 0 };
const boolean = { type: "boolean" };
const date = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const decimal = {
  type: "string",
  pattern: "^-?\\d+(?:\\.\\d+)?$",
  description: "Exact decimal amount; preserve as a string for arithmetic.",
};
const currency = { type: "string", pattern: "^[A-Z]{3}$" };
const purpose = { type: "string", enum: PURPOSES };
const flow = { type: "string", enum: ECONOMIC_FLOWS };
const confidence = { type: "string", enum: confidenceSchema.options };
const category = { type: "string", enum: Object.keys(CATEGORY_LABELS) };
const statuses = [...BANK_TRANSACTION_STATUSES, "UNKNOWN"];
const status = { type: "string", enum: statuses };
const array = (items: Schema) => ({ type: "array", items });
const nullable = (schema: Schema) => ({ anyOf: [schema, { type: "null" }] });
function object(properties: Record<string, Schema>, optional: string[] = []) {
  return {
    type: "object" as const,
    properties,
    required: Object.keys(properties).filter((key) => !optional.includes(key)),
  };
}
const fetchRequest = {
  date_from: nullable(date),
  date_to: nullable(date),
  status: nullable(string),
};
const fetchSuccess = object({
  ...fetchRequest,
  completed_at: string,
  pagination_complete: { const: true },
  history_complete: { const: "unknown" },
  returned_count: count,
  earliest_transaction_date: nullable(date),
  latest_transaction_date: nullable(date),
  latest_booked_transaction_date: nullable(date),
});
const dataStatus = array(object({
  account_ref: string,
  resource: { type: "string", enum: ["balances", "transactions"] },
  request: object(fetchRequest),
  last_attempt_at: string,
  last_result: { type: "string", enum: ["running", "success", "failed"] },
  error_code: nullable(string),
  last_success: nullable(fetchSuccess),
  broad_success: nullable(fetchSuccess),
}, ["broad_success"]));
const consent = object({
  state: { type: "string", enum: ["unknown", "active", "expiring", "expired"] },
  expires_at: nullable(string),
  expiry_source: { type: "string", enum: ["unknown", "provider"] },
  warning: nullable(string),
});
const refStability = {
  type: "string",
  enum: ACCOUNT_REF_STABILITIES,
  description: "Whether account_ref survives a bank reconnect. Anything but stable names why it will change.",
};
const observations = { consent, data_status: dataStatus };
const error = object({
  error: object({ code: string, message: string, reconnect_url: string }),
  data_status: dataStatus,
  consent,
}, ["consent"]);
const totals = array(object({
  currency, count, debit: decimal, credit: decimal, net: decimal,
}));
const statusCounts = object(Object.fromEntries(statuses.map((key) => [key, count])));
const totalsProperties = {
  date_from: date,
  date_to: date,
  matched_count: count,
  status: { type: "string", enum: [...statuses, "all"] },
  status_counts: statusCounts,
  totals_by_status: object(Object.fromEntries(statuses.map((key) => [key, totals]))),
  totals,
  classified_totals: array(object({
    currency,
    ...Object.fromEntries(ECONOMIC_FLOWS.map((key) => [key, decimal])),
  })),
  totals_scope: string,
};
const transaction = object({
  transaction_ref: string,
  override_supported: boolean,
  override_reason: nullable(string),
  account_ref: string,
  date,
  amount_decimal: decimal,
  currency,
  merchant: string,
  status,
  category_key: category,
  flow_kind: flow,
  purpose,
  purpose_source: {
    type: "string",
    enum: PURPOSE_SOURCES,
    description: "category_default means no rule labelled this; save a rule or override if it is wrong.",
  },
  project: nullable(string),
  merchant_key: string,
  direction: { type: "string", enum: ["debit", "credit"] },
  raw_descriptor: string,
  provider_amount_decimal: decimal,
  category_label: string,
  confidence,
  matched_rule_id: nullable(string),
  classification_source: { type: "string", enum: sourceSchema.options },
  classification_reason: string,
  event_kind: { type: "string", enum: eventSchema.options },
  zero_amount: boolean,
}, ["merchant_key", "direction", "raw_descriptor", "provider_amount_decimal", "category_label", "confidence",
  "matched_rule_id", "classification_source", "classification_reason", "event_kind", "zero_amount"]);
const analysisProperties = {
  estimate: string,
  account_count: count,
  generated_at: string,
  baseline: nullable(object({
    currency,
    discretionary_monthly_spend: number,
    raise_target: number,
    target_percentage: number,
  })),
  currency_summary: object({ primary_currency: nullable(currency), other_currencies: array(currency) }),
  debug_counts: object({
    behavioural_transactions: count,
    excluded_non_booked_transactions: count,
    status_counts: statusCounts,
    excluded_one_off_transactions: count,
    fixed_cost_transactions: count,
    total_transactions: count,
    uncertain_transactions: count,
    wealth_flow_transactions: count,
  }, ["excluded_non_booked_transactions", "status_counts"]),
  fixed_cost_context: array(object({ category_key: category, label: string, merchant_examples: array(string), monthly_spend: number })),
  habit_merchants: array(object({
    average_spend: number, category_key: category, confidence, count, label: string,
    monthly_spend: number, pattern: { type: "string", enum: ["habit", "one_off", "sporadic", "subscription_candidate"] },
  })),
  subscriptions: array(object({ confidence, count, label: string, monthly_spend: number, sample_amount: number })),
  top_levers: array(object({
    category_key: category, confidence, controllability_score: number,
    estimated_half_cut_impact: number, label: string, merchant_examples: array(string),
    monthly_spend: number, target_coverage: number,
  })),
  uncertain_spend: array(object({
    label: string, merchant_family: string, monthly_spend: number, reason: string, transaction_count: count,
  }, ["merchant_family"])),
};
const analysis = {
  ...object(analysisProperties, ["estimate"]),
  description: "Monthly analysis amounts are numeric estimates, separate from exact period totals.",
};
const period = object({ ...totalsProperties, analysis }, ["totals_by_status"]);

function output(success: Schema): NonNullable<Tool["outputSchema"]> {
  return { type: "object", anyOf: [success, error] };
}

const changeFields = {
  count: { type: "integer" }, debit: decimal, credit: decimal, net: decimal,
  ...Object.fromEntries(ECONOMIC_FLOWS.map((key) => [key, decimal])),
};
const comparisonContext = object({
  overlapping: boolean, equal_length: boolean, current_calendar_days: count,
  previous_calendar_days: count, interpretation: string,
});
const activity = object({
  ...changeFields, count, currency, active_days: count, first_date: date, last_date: date,
  account_count: count, merchant_count: count, min_magnitude: decimal, max_magnitude: decimal,
});
const labels = object({
  purpose, project: nullable(string), flow_kind: flow, matched_rule_id: nullable(string),
  purpose_source: { type: "string", enum: PURPOSE_SOURCES },
});

export const OUTPUT_SCHEMAS = {
  get_transaction_breakdown: output(object({
    ...observations, date_from: date, date_to: date, previous_from: date, previous_to: date,
    comparison: comparisonContext, group_by: array({ type: "string", enum: dimensions }),
    matched_groups: count, next_offset: nullable(count), scope: string,
    groups: array(object({
      currency, status, key: {
        type: "object",
        properties: Object.fromEntries(dimensions.map((name) =>
          [name, name === "override_supported" ? boolean : nullable(string)])),
        additionalProperties: false,
      },
      current: nullable(activity), previous: nullable(activity), change: object(changeFields),
      observed_in: { type: "string", enum: ["current_only", "previous_only", "both"] },
    }, ["previous", "change", "observed_in"])),
  }, ["previous_from", "previous_to", "comparison"])),
  preview_classification_rule: output(object({
    ...observations, date_from: date, date_to: date, rule_id: string, scope: string,
    operation: { type: "string", enum: ["create", "replace", "delete"] },
    evaluated: count, matched_before: count, matched_after: count, overridden_matches: count,
    purpose_changes: count, project_changes: count, flow_changes: count, provenance_only: count,
    changed_count: count, affected_totals: totals,
    examples: array(object({ date, merchant: string, currency, amount_decimal: decimal, before: labels, after: labels })),
  })),
  upsert_classification_rule: output(object({ rule: z.toJSONSchema(financialRuleSchema, { target: "draft-7" }) })),
  delete_classification_rule: output(object({ id: string, deleted: boolean })),
  set_transaction_override: output(object({ override: nullable(z.toJSONSchema(transactionOverrideSchema, { target: "draft-7" })) })),
  get_connection_status: output({
    anyOf: [
      object({ contract: object({
        tools: { type: "object", additionalProperties: array(string) },
        choices: { type: "object", additionalProperties: array(string) },
      }) }),
      object({ connected: { const: false }, connect_url: string, message: string }),
      object({
        connected: { const: true }, connected_at: string, consent_expires_at: nullable(string),
        country: string, provider: string, reconnect_url: string,
        accounts: array(object({ account_ref: string, account_ref_stability: refStability, account_type: nullable(string), currency: nullable(currency) })),
        ...observations,
      }, ["accounts"]),
    ]
  }),
  get_account_summary: output(object({
    accounts: array(object({
      account_ref: string, account_ref_stability: refStability,
      account_type: nullable(string), currency: nullable(currency),
      details_available: boolean,
      balances: array(object({
        amount_decimal: decimal, currency, type: nullable(string),
        reference_date: nullable(date), last_change_date_time: nullable(string),
      })),
      name: string, transaction_count: count, status_counts: statusCounts, transaction_currencies: array(currency),
    })),
    date_from: date, date_to: date, ...observations,
  })),
  summarize_spending: output(object({ ...totalsProperties, ...analysisProperties, ...observations }, ["totals_by_status", "estimate"])),
  find_transactions: output(object({
    ...totalsProperties, pending: object(totalsProperties, ["totals_by_status"]), transactions: array(transaction), page_limited_by_size: boolean,
    page_offset: count, remaining_count: count, cursor_expires_at: nullable(string),
    next_cursor: nullable(string), truncated: boolean, ...observations,
  }, ["totals_by_status", "pending"])),
  get_transaction_totals: output(object({ ...totalsProperties, pending: object(totalsProperties, ["totals_by_status"]), ...observations }, ["totals_by_status", "pending"])),
  compare_spending_periods: output(object({
    current: period, previous: period, discretionary_monthly_change: nullable(number),
    baseline_comparison: { type: "string", enum: ["comparable", "different_currencies", "missing_current", "missing_previous", "missing_both"] },
    comparison_warning: string,
    comparison: comparisonContext, exact_changes: array(object({ currency, ...changeFields })), ...observations,
  }, ["comparison_warning"])),
  list_classification_rules: output(object({
    rules: array(z.toJSONSchema(financialRuleSchema, { target: "draft-7", io: "input" })),
    overrides: array(z.toJSONSchema(transactionOverrideSchema, { target: "draft-7" })),
  })),
  get_recurring_transactions: output(object({
    date_from: date, date_to: date,
    evaluated_on: date,
    cadence_totals: array(object({
      currency, cadence: { type: "string", enum: cadences }, count,
      sum_last_amounts_decimal: { ...decimal, description: "Sum of last observations for matching streams before paging, not an upcoming bill." },
    })),
    merchant_amount_changes: array(object({ merchant: string, currency, purpose, project: nullable(string), evidence: string, amount_changes: array(object({ date, previous_date: date, previous_account_ref: string, account_ref: string, previous_amount_decimal: decimal, amount_decimal: decimal, difference_decimal: decimal })) })),
    recurring: array(object({
      account_ref: string, merchant: string, currency, purpose, project: nullable(string),
      observation_count: count,
      cadence: nullable({ type: "string", enum: cadences }),
      confidence, last_charge_date: date, last_amount_decimal: decimal,
      previous_amount_decimal: nullable(decimal), next_expected_date: nullable(date),
      amount_changes: array(object({ date, previous_amount_decimal: decimal, amount_decimal: decimal, difference_decimal: decimal })),
      amount_change_count: count, amount_changes_truncated: boolean,
      days_until_expected: nullable({ type: "integer", description: "Signed UTC days from evaluated_on. Negative alone does not establish overdue status." }),
      latest_change: nullable({ type: "string", enum: ["increase", "decrease", "unchanged"] }),
      charge_state: { type: "string", enum: chargeStates },
      overdue_not_observed: nullable(boolean),
      evidence_reason: nullable({ type: "string", enum: ["fetch_unavailable", "incomplete_pagination", "stale_fetch", "incompatible_status_coverage", "insufficient_date_coverage", "ambiguous_multiple_charges", "insufficient_cadence_evidence"] }),
      provider_history_complete: { const: "unknown" }, grace_days: count,
    })),
    matched_count: count, next_offset: nullable(count), paging_note: string, estimate: string, ...observations,
  })),
} satisfies Record<string, NonNullable<Tool["outputSchema"]>>;
