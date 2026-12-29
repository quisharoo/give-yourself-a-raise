import type { AnalysisDebugCounts, AnalysisLever, SpendingAnalysis } from "./types";

export function getDominantCurrency(analysis: SpendingAnalysis) {
  return analysis.baseline?.currency ?? analysis.currencySummary.primaryCurrency ?? "EUR";
}

export function getFilteredTransactionShare(debugCounts: AnalysisDebugCounts) {
  const filteredTransactions =
    debugCounts.wealthFlowTransactions +
    debugCounts.fixedCostTransactions +
    debugCounts.excludedOneOffTransactions;

  return debugCounts.totalTransactions ? filteredTransactions / debugCounts.totalTransactions : 0;
}

export function recoveryPlan(levers: AnalysisLever[], targetAmount: number) {
  const targetCents = Math.round(targetAmount * 100);
  let totalCents = 0;
  let actions = 0;
  for (const [index, lever] of levers.entries()) {
    totalCents += Math.round(lever.estimatedHalfCutImpact * 100);
    if (!actions && targetCents > 0 && totalCents >= targetCents) actions = index + 1;
  }
  return {
    actions,
    total: totalCents / 100,
    remaining: Math.max(0, targetCents - totalCents) / 100,
    coverage: targetCents > 0 ? Math.min(1, totalCents / targetCents) : 0,
  };
}

export const targetBounds = {
  percentage: { min: 1, max: 50 },
  amount: { min: 25, max: 5000 },
};
export type TargetMode = keyof typeof targetBounds;

export function parseTarget(draft: string, mode: TargetMode) {
  const { min, max } = targetBounds[mode];
  const value = Number(draft);
  return /^\d+$/.test(draft) && value >= min && value <= max ? value : null;
}

export function cashTarget(value: number) {
  const { min, max } = targetBounds.amount;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function cashPresets(defaultAmount: number) {
  return [...new Set([0.5, 1, 1.5].map((factor) => cashTarget(defaultAmount * factor)))];
}

export function formatGeneratedAt(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "unknown";
  return new Intl.DateTimeFormat("en-IE", {
    day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
  }).format(date);
}

export function formatPercent(value: number) {
  const rounded = Math.round(value * 100);
  if (value > 0 && rounded === 0) return "<1%";
  if (value < 1 && rounded === 100) return ">99%";
  return `${rounded}%`;
}
