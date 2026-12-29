"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import {
  cashPresets, cashTarget, formatGeneratedAt, formatPercent, parseTarget,
  recoveryPlan, targetBounds, type TargetMode,
  getDominantCurrency,
  getFilteredTransactionShare,
} from "@/lib/analysis/presentation";
import type { HabitMerchant, SpendingAnalysis, SubscriptionAuditItem } from "@/lib/analysis/types";
import { BankPicker, type BankCountry } from "./bank-picker";

type AnalysisState =
  | { status: "loading" }
  | { status: "signed-out" }
  | { status: "missing"; message: string }
  | { status: "error"; message: string }
  | { status: "ready"; analysis: SpendingAnalysis; source: "fixture" | "live" };

type RecurringRow = {
  detail: string;
  key: string;
  label: string;
  monthlySpend: number;
  pattern: "habit" | "subscription";
};

// A change of origin always navigates to a new document.
const subscribeOrigin = () => () => {};

export function AnalysisPanel({
  bankCountries,
  callbackUrl,
  expectedOrigin,
  initialAnalysis,
  initialSource,
}: {
  bankCountries: BankCountry[];
  callbackUrl: string | null;
  expectedOrigin: string | null;
  initialAnalysis: SpendingAnalysis | null;
  initialSource: "fixture" | "live" | null;
}) {
  const [state, setState] = useState<AnalysisState>(() =>
    initialAnalysis && initialSource
      ? { status: "ready", analysis: initialAnalysis, source: initialSource }
      : { status: "loading" },
  );
  // The server cannot know the browser origin behind a proxy. Hydrate its
  // markup before displaying a mismatch warning.
  const browserOrigin = useSyncExternalStore(subscribeOrigin, () => window.location.origin, () => null);

  useEffect(() => {
    if (initialAnalysis && initialSource) return;
    const controller = new AbortController();
    async function loadAnalysis() {
      try {
        const response = await fetch("/api/enable-banking/analysis", {
          cache: "no-store",
          credentials: "include",
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.redirected && new URL(response.url).pathname === "/login") {
          setState({ status: "signed-out" });
          return;
        }
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) {
          const message = typeof data?.error === "string" ? data.error : "Unable to load the spending brief.";
          setState({ status: response.status === 404 ? "missing" : "error", message });
          return;
        }
        setState({ status: "ready", analysis: data, source: "live" });
      } catch {
        if (!controller.signal.aborted) {
          setState({ status: "error", message: "Check your connection and try again." });
        }
      }
    }
    void loadAnalysis();
    return () => controller.abort();
  }, [initialAnalysis, initialSource]);

  if (state.status === "signed-out") {
    return (
      <section className="shell-panel space-y-3">
        <h1>Your session has ended.</h1>
        <a className="button button-primary" href="/login">Sign in again</a>
      </section>
    );
  }

  const originMismatch =
    Boolean(expectedOrigin) &&
    Boolean(browserOrigin) &&
    expectedOrigin !== browserOrigin;

  if (state.status === "loading") {
    return <LoadingExperience />;
  }

  if (state.status === "missing") {
    return (
      <LandingExperience
        bankCountries={bankCountries}
        callbackUrl={callbackUrl}
        browserOrigin={browserOrigin}
        expectedOrigin={expectedOrigin}
        message={state.message}
        originMismatch={originMismatch}
      />
    );
  }

  if (state.status === "error") {
    return (
      <ErrorExperience
        bankCountries={bankCountries}
        expectedOrigin={expectedOrigin}
        message={state.message}
      />
    );
  }

  return (
    <ReadyAnalysis
      analysis={state.analysis}
      callbackUrl={callbackUrl}
      browserOrigin={browserOrigin}
      expectedOrigin={expectedOrigin}
      originMismatch={originMismatch}
      source={state.source}
    />
  );
}

function LandingExperience({
  bankCountries,
  browserOrigin,
  callbackUrl,
  expectedOrigin,
  message,
  originMismatch,
}: {
  bankCountries: BankCountry[];
  browserOrigin: string | null;
  callbackUrl: string | null;
  expectedOrigin: string | null;
  message: string;
  originMismatch: boolean;
}) {
  return (
    <section className="app-stack">
      {originMismatch ? (
        <NoticeBlock
          callbackUrl={callbackUrl}
          browserOrigin={browserOrigin}
          expectedOrigin={expectedOrigin}
        />
      ) : null}

      <section className="hero-grid">
        <article className="shell-panel thesis-hero">
          <div className="hero-copy">
            <p className="eyebrow">Private financial brief</p>
            <h1 className="hero-title">
              Find a real 10% raise in spending power without pretending the whole budget is negotiable.
            </h1>
            <p className="hero-body">
              This is not a budgeting dashboard. It strips out wealth flow, fixed costs, and low-confidence
              merchant noise so the output stays narrow, inspectable, and worth acting on.
            </p>
          </div>

          <BankPicker
            countries={bankCountries}
            expectedOrigin={expectedOrigin}
          />

          <div className="hero-footnote">
            <span className="hero-footnote-line" />
            <p>{message}</p>
          </div>
        </article>

        <aside className="shell-panel belief-rail">
          <div className="rail-section">
            <p className="eyebrow">How the model keeps its nerve</p>
            <div className="rule-list">
              <RuleRow
                title="Wealth flow stays out"
                body="Savings transfers, FX, and internal money movement are excluded before ranking."
              />
              <RuleRow
                title="Fixed costs stay visible"
                body="Housing, utilities, and fees remain context, not fake cut opportunities."
              />
              <RuleRow
                title="Ambiguity stays explicit"
                body="Unclear merchant groups remain broad instead of being over-classified."
              />
            </div>
          </div>

          <div className="rail-section rail-section-tinted">
            <p className="eyebrow">What you get after connect</p>
            <ul className="check-list">
              <li>One ranked starting action</li>
              <li>Follow-up levers sized by realistic recovery</li>
              <li>Proof of what was excluded and why</li>
            </ul>
          </div>
        </aside>
      </section>

      <section className="editorial-band">
        <div className="band-copy">
          <p className="eyebrow">Product thesis</p>
          <p className="band-text">
            The right outcome is not a perfect category tree. The right outcome is a short list of
            discretionary moves that could realistically free up monthly spending power.
          </p>
        </div>
      </section>
    </section>
  );
}

function LoadingExperience() {
  return (
    <section className="app-stack" aria-busy="true">
      <p className="sr-only" role="status">Loading your spending brief…</p>
      <section className="hero-grid">
        <article className="shell-panel thesis-hero">
          <div className="hero-copy">
            <div className="skeleton skeleton-chip" />
            <div className="skeleton skeleton-title" />
            <div className="skeleton skeleton-title skeleton-title-short" />
            <div className="skeleton skeleton-body" />
            <div className="skeleton skeleton-body skeleton-body-short" />
          </div>
          <div className="hero-cta-row">
            <div className="skeleton skeleton-button" />
            <div className="skeleton skeleton-button skeleton-button-ghost" />
          </div>
        </article>

        <aside className="shell-panel belief-rail">
          <div className="skeleton skeleton-chip" />
          <div className="skeleton skeleton-rule" />
          <div className="skeleton skeleton-rule" />
          <div className="skeleton skeleton-rule" />
          <div className="skeleton skeleton-panel" />
        </aside>
      </section>

      <section className="recommendation-grid">
        <article className="shell-panel recommendation-hero">
          <div className="skeleton skeleton-chip" />
          <div className="skeleton skeleton-metric" />
          <div className="skeleton skeleton-body" />
          <div className="skeleton skeleton-controls" />
          <div className="skeleton skeleton-primary" />
        </article>

        <section className="action-stack">
          <div className="skeleton skeleton-action" />
          <div className="skeleton skeleton-action" />
          <div className="skeleton skeleton-action" />
        </section>
      </section>

      <section className="proof-grid">
        <div className="shell-panel proof-panel">
          <div className="skeleton skeleton-proof-header" />
          <div className="skeleton skeleton-proof-grid" />
        </div>
        <div className="shell-panel proof-panel">
          <div className="skeleton skeleton-proof-header" />
          <div className="skeleton skeleton-list" />
        </div>
      </section>
    </section>
  );
}

function ErrorExperience({
  bankCountries,
  expectedOrigin,
  message,
}: {
  bankCountries: BankCountry[];
  expectedOrigin: string | null;
  message: string;
}) {
  return (
    <section className="app-stack">
      <article className="shell-panel error-stage">
        <div className="hero-copy">
          <p className="eyebrow">Analysis unavailable</p>
          <h1 className="hero-title hero-title-compact">The spending brief could not be built.</h1>
          <p className="hero-body" role="alert">{message}</p>
          <button type="button" className="button button-secondary" onClick={() => window.location.reload()}>
            Retry analysis
          </button>
        </div>

        <BankPicker
          countries={bankCountries}
          expectedOrigin={expectedOrigin}
        />
      </article>
    </section>
  );
}

function ReadyAnalysis({
  analysis,
  browserOrigin,
  callbackUrl,
  expectedOrigin,
  originMismatch,
  source,
}: {
  analysis: SpendingAnalysis;
  browserOrigin: string | null;
  callbackUrl: string | null;
  expectedOrigin: string | null;
  originMismatch: boolean;
  source: "fixture" | "live";
}) {
  const baseline = analysis.baseline?.discretionaryMonthlySpend ? analysis.baseline : null;
  const dominantCurrency = getDominantCurrency(analysis);
  const filteredShare = getFilteredTransactionShare(analysis.debugCounts);
  const recurringRows = useMemo(
    () => buildRecurringRows(analysis.habitMerchants, analysis.subscriptions, dominantCurrency),
    [analysis.habitMerchants, analysis.subscriptions, dominantCurrency],
  );
  const defaultCash = cashTarget(baseline?.raiseTarget ?? 0);
  const [targetMode, setTargetMode] = useState<TargetMode>("percentage");
  const [targets, setTargets] = useState({
    percentage: Math.round((baseline?.targetPercentage ?? 0) * 100),
    amount: defaultCash,
  });
  const [draft, setDraft] = useState<string | null>(null);
  const active = targets[targetMode];
  const invalid = draft !== null && parseTarget(draft, targetMode) === null;
  const { min, max } = targetBounds[targetMode];
  const percentAmount = Math.round(((baseline?.discretionaryMonthlySpend ?? 0) * targets.percentage) / 100);
  const minimumApplies = targetMode === "percentage" && percentAmount < targetBounds.amount.min;
  const activeTargetAmount = !baseline ? 0 : targetMode === "amount"
    ? targets.amount
    : Math.max(targetBounds.amount.min, percentAmount);

  function chooseTarget(value: number) {
    setTargets({ ...targets, [targetMode]: value });
    setDraft(null);
  }

  function switchMode(mode: TargetMode) {
    setDraft(null);
    setTargetMode(mode);
  }

  const retargetedLevers = baseline
    ? analysis.topLevers.map((lever) => ({
        ...lever,
        targetCoverage: lever.estimatedHalfCutImpact / Math.max(activeTargetAmount, 1),
      }))
    : analysis.topLevers;
  const primaryLever = retargetedLevers[0];
  const secondaryLevers = retargetedLevers.slice(1, 5);
  const plan = recoveryPlan(retargetedLevers, activeTargetAmount);
  const targetPresets = targetMode === "percentage" ? [5, 10, 15] : cashPresets(defaultCash);

  return (
    <section className="app-stack">
      {originMismatch ? (
        <NoticeBlock
          callbackUrl={callbackUrl}
          browserOrigin={browserOrigin}
          expectedOrigin={expectedOrigin}
        />
      ) : null}

      {source === "fixture" ? (
        <section className="callout callout-neutral">
          Sample mode uses synthetic data. No bank account is connected.
        </section>
      ) : null}

      <section className="hero-grid">
        <article className="shell-panel thesis-hero thesis-hero-live">
          <div className="hero-copy">
            <div className="brief-meta-row">
              <span className={`chip ${source === "fixture" ? "chip-accent" : "chip-success"}`}>
                {source === "fixture" ? "Sample analysis" : "Live analysis"}
              </span>
              <span className="dashboard-inline-note">
                Generated {formatGeneratedAt(analysis.generatedAt)}
              </span>
            </div>

            <p className="eyebrow">Monthly raise target</p>
            <h1 className="hero-title hero-title-live" aria-live="polite" aria-atomic="true">
              <span className="sr-only">Monthly raise target </span>
              {baseline ? formatCurrency(activeTargetAmount, baseline.currency) : "Unavailable"}
            </h1>
            <p className="hero-body">
              {primaryLever && baseline
                ? `${primaryLever.label} is the clearest place to start. Halving spending across these categories could cover ${formatPercent(
                    plan.coverage,
                  )} of the target.`
                : "There is too little discretionary spending evidence to recommend a starting point."}
            </p>
          </div>

          {baseline ? (
            <div className="brief-control-row">
              <div className="target-mode-strip" role="group" aria-label="Target unit">
                <button
                  className="target-mode-button"
                  aria-pressed={targetMode === "percentage"}
                  onClick={() => switchMode("percentage")}
                  type="button"
                >
                  Percent
                </button>
                <button
                  className="target-mode-button"
                  aria-pressed={targetMode === "amount"}
                  onClick={() => switchMode("amount")}
                  type="button"
                >
                  Cash
                </button>
              </div>

              <label className="target-field">
                <span className="target-input-wrap">
                  <span className="target-prefix" aria-hidden="true">
                    {targetMode === "percentage" ? "%" : baseline.currency}
                  </span>
                  <input
                    aria-label={targetMode === "percentage" ? "Percent target" : `Cash target in ${baseline.currency}`}
                    aria-invalid={invalid}
                    aria-describedby="target-hint"
                    className="target-input"
                    inputMode="numeric"
                    onChange={(event) => {
                      const next = event.target.value;
                      setDraft(next);
                      const value = parseTarget(next, targetMode);
                      if (value !== null) setTargets({ ...targets, [targetMode]: value });
                    }}
                    onBlur={() => { if (!invalid) setDraft(null); }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setDraft(null);
                    }}
                    type="text"
                    value={draft ?? active}
                  />
                </span>
              </label>

              <div className="target-preset-row" role="group" aria-label="Target presets">
                {targetPresets.map((preset) => (
                  <button
                    key={preset}
                    className="target-preset"
                    aria-pressed={!invalid && active === preset}
                    onClick={() => chooseTarget(preset)}
                    type="button"
                  >
                    {targetMode === "percentage" ? `${preset}%` : formatCurrency(preset, baseline.currency)}
                  </button>
                ))}
              </div>
              <p id="target-hint" className="dashboard-inline-note col-span-full" role="status">
                Enter a whole number from {min} to {max}.
                {invalid && " Showing the last valid target. Press Escape to restore it."}
                {minimumApplies && ` Minimum target of ${formatCurrency(targetBounds.amount.min, baseline.currency)} applies.`}
              </p>
            </div>
          ) : null}
        </article>

        <aside className="shell-panel belief-rail belief-rail-live">
          <div className="rail-stat">
            <p className="eyebrow">Discretionary baseline</p>
            <p className="rail-value">
              {baseline ? formatCurrency(baseline.discretionaryMonthlySpend, baseline.currency) : "—"}
            </p>
          </div>
          <div className="rail-stat">
            <p className="eyebrow">Actions to hit target</p>
            <p className="rail-value">{plan.actions || (primaryLever && baseline ? "Out of reach" : "—")}</p>
          </div>
          <div className="rail-stat">
            <p className="eyebrow">Booked rows excluded for transfers, fixed costs or one-offs</p>
            <p className="rail-value">{formatPercent(filteredShare)}</p>
          </div>
          <div className="rail-section rail-section-tinted">
            <p className="eyebrow">Estimated monthly savings</p>
            <p className="rail-copy">
              {primaryLever && baseline
                ? `Halving spending in the ranked categories could free up ${formatCurrency(plan.total, dominantCurrency)} each month.`
                : "There are no ranked categories to estimate savings from yet."}
              {primaryLever && baseline && plan.remaining > 0 &&
                ` That leaves ${formatCurrency(plan.remaining, dominantCurrency)} to reach your target.`}
            </p>
          </div>
        </aside>
      </section>

      <section className="recommendation-grid">
        <article className="shell-panel recommendation-hero">
          <div className="space-y-3">
            <p className="eyebrow">Start here</p>
            {primaryLever && baseline ? (
              <>
                <div className="feature-header">
                  <h2 className="feature-title">{primaryLever.label}</h2>
                  <p className="action-amount action-amount-small">
                    {formatCurrency(primaryLever.estimatedHalfCutImpact, baseline.currency)}
                  </p>
                </div>
                <p className="hero-body">
                  {formatCurrency(primaryLever.monthlySpend, baseline.currency)} each month. Halving this could cover{" "}
                  {formatPercent(primaryLever.targetCoverage)} of the current target. Classification confidence is {primaryLever.confidence}. Examples include{" "}
                  {primaryLever.merchantExamples.join(", ")}.
                </p>
              </>
            ) : (
              <EmptyCopy>
                No confident top lever surfaced. The feed is still dominated by excluded flows or unresolved
                merchant noise.
              </EmptyCopy>
            )}
          </div>
        </article>

        <section className="action-stack">
          <div className="section-heading">
            <h2 className="eyebrow">Follow-up actions</h2>
            <p className="section-copy">
              Ranked by monthly spending and how much control you have over it. Amounts show the estimated savings from a 50% cut.
            </p>
          </div>

          {secondaryLevers.length === 0 || !baseline ? (
            <article className="shell-panel">
              <EmptyCopy>No confident follow-up actions are ready yet.</EmptyCopy>
            </article>
          ) : (
            secondaryLevers.map((lever, index) => (
              <article key={lever.categoryKey} className="shell-panel action-row">
                <div className="action-row-index">0{index + 2}</div>
                <div className="action-row-copy">
                  <h3 className="action-row-title">{lever.label}</h3>
                  <p className="action-row-body">
                    {formatCurrency(lever.monthlySpend, baseline.currency)} each month. Classification confidence is {lever.confidence}. Examples include{" "}
                    {lever.merchantExamples.join(", ")}.
                  </p>
                </div>
                <div className="action-row-value">
                  <p className="action-row-amount">
                    {formatCurrency(lever.estimatedHalfCutImpact, baseline.currency)}
                  </p>
                  <p className="action-row-coverage">{formatPercent(lever.targetCoverage)} of target</p>
                </div>
              </article>
            ))
          )}
        </section>
      </section>

      <section className="proof-grid">
        <article className="shell-panel proof-panel proof-panel-wide">
          <div className="section-heading">
            <p className="eyebrow">Model boundaries</p>
            <h2 className="proof-title">What stays out of the ranking</h2>
          </div>

          <div className="boundary-grid">
            <BoundaryStat
              label="Wealth flow"
              value={String(analysis.debugCounts.wealthFlowTransactions)}
            />
            <BoundaryStat
              label="Fixed cost"
              value={String(analysis.debugCounts.fixedCostTransactions)}
            />
            <BoundaryStat
              label="One-off spend"
              value={String(analysis.debugCounts.excludedOneOffTransactions)}
            />
            <BoundaryStat
              label="Uncertain transactions"
              value={String(analysis.debugCounts.uncertainTransactions)}
            />
          </div>

          <div className="proof-columns">
            <CompactList
              emptyMessage="No fixed-cost context detected in the primary currency."
              items={analysis.fixedCostContext.map((item) => ({
                key: item.categoryKey,
                label: item.label,
                value: formatCurrency(item.monthlySpend, dominantCurrency),
                detail: item.merchantExamples.join(", "),
              }))}
              title="Fixed costs remain visible as context."
            />

            <article className="proof-note">
              <p className="proof-note-text">
                {analysis.estimate ?? "Monthly estimates use the sample transactions shown in this example."}
                {" "}Transfers and fixed costs stay outside the discretionary baseline.
              </p>
            </article>
          </div>
        </article>

        <article className="shell-panel proof-panel">
          <div className="section-heading">
            <p className="eyebrow">Recurring pressure</p>
            <h2 className="proof-title">Estimated monthly costs by merchant</h2>
          </div>

          {recurringRows.length === 0 ? (
            <EmptyCopy>No recurring merchant groups were strong enough to surface.</EmptyCopy>
          ) : (
            <div className="recurring-stack">
              {recurringRows.map((row) => (
                <article key={row.key} className="recurring-row">
                  <div>
                    <div className="recurring-label-row">
                      <h3 className="recurring-title">{row.label}</h3>
                      <span
                        className={`chip ${row.pattern === "subscription" ? "chip-accent" : "chip-quiet"}`}
                      >
                        {row.pattern === "subscription" ? "possible subscription" : "habit"}
                      </span>
                    </div>
                    <p className="recurring-body">{row.detail}</p>
                  </div>
                  <p className="recurring-value">{formatCurrency(row.monthlySpend, dominantCurrency)}</p>
                </article>
              ))}
            </div>
          )}
        </article>
      </section>

      <section className="proof-grid">
        <ExpandablePanel
          meta={countLabel(analysis.uncertainSpend.length, "group")}
          title="Open questions and uncertainty"
        >
          {analysis.uncertainSpend.length === 0 ? (
            <EmptyCopy>No unresolved merchant groups are currently muddying the result.</EmptyCopy>
          ) : (
            <div className="disclosure-stack">
              {analysis.uncertainSpend.map((item) => (
                <DisclosureRow
                  key={item.label}
                  detail={item.reason}
                  label={item.label}
                  meta={countLabel(item.transactionCount, "transaction")}
                  value={formatCurrency(item.monthlySpend, dominantCurrency)}
                />
              ))}
            </div>
          )}
        </ExpandablePanel>

        <ExpandablePanel
          meta={countLabel(analysis.accountCount, "account")}
          title="Connection and evidence"
        >
          <div className="disclosure-stack">
            <DisclosureRow
              detail={source === "fixture"
                ? "This example uses synthetic transactions."
                : "This brief uses data returned by your linked bank."}
              label="Session source"
              meta={source === "fixture" ? "sample" : "live"}
              value={analysis.currencySummary.primaryCurrency ?? "—"}
            />
            <DisclosureRow
              detail="The brief uses booked transactions only. The bank may return a partial history."
              label="Transactions analysed"
              meta="booked"
              value={String(analysis.debugCounts.totalTransactions)}
            />
            {analysis.debugCounts.excludedNonBookedTransactions !== undefined && (
              <DisclosureRow
                detail={`Pending transactions excluded · ${analysis.debugCounts.statusCounts?.PDNG ?? 0}`}
                label="Non-booked transactions"
                meta="excluded"
                value={String(analysis.debugCounts.excludedNonBookedTransactions)}
              />
            )}
            {analysis.currencySummary.otherCurrencies.length > 0 && (
              <DisclosureRow
                detail="These currencies are excluded from the monthly baseline. No conversion is applied."
                label="Other spending currencies"
                meta="excluded"
                value={analysis.currencySummary.otherCurrencies.join(", ")}
              />
            )}
            {source === "live" && (
              <button type="button" className="button button-secondary" onClick={() => window.location.reload()}>
                Refresh analysis
              </button>
            )}
          </div>
        </ExpandablePanel>
      </section>
    </section>
  );
}

function countLabel(value: number, noun: string) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function ExpandablePanel({
  children,
  meta,
  title,
}: {
  children: React.ReactNode;
  meta: string;
  title: string;
}) {
  return (
    <article className="shell-panel proof-panel">
      <details className="brief-details" open>
        <summary className="brief-details-summary">
          <span className="disclosure-arrow" aria-hidden="true">›</span>
          <span>{title}</span>
          <span className="brief-details-meta">{meta}</span>
        </summary>
        <div className="brief-details-body">{children}</div>
      </details>
    </article>
  );
}

function BoundaryStat({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <article className="boundary-stat">
      <p className="eyebrow">{label}</p>
      <p className="boundary-value">{value}</p>
    </article>
  );
}

function DisclosureRow({
  detail,
  label,
  meta,
  value,
}: {
  detail: string;
  label: string;
  meta: string;
  value: string;
}) {
  return (
    <article className="disclosure-row">
      <div>
        <div className="recurring-label-row">
          <p className="recurring-title">{label}</p>
          <span className="chip chip-quiet">{meta}</span>
        </div>
        <p className="recurring-body">{detail}</p>
      </div>
      <p className="recurring-value">{value}</p>
    </article>
  );
}

function RuleRow({
  body,
  title,
}: {
  body: string;
  title: string;
}) {
  return (
    <article className="rule-row">
      <p className="rule-title">{title}</p>
      <p className="rule-body">{body}</p>
    </article>
  );
}

function NoticeBlock({
  callbackUrl,
  browserOrigin,
  expectedOrigin,
}: {
  callbackUrl: string | null;
  browserOrigin: string | null;
  expectedOrigin: string | null;
}) {
  return (
    <section className="callout callout-danger">
      <p className="font-semibold text-[var(--foreground)]">Origin mismatch</p>
      <p className="mt-2 text-sm leading-6">
        Open the app on <span className="font-mono text-xs break-all">{expectedOrigin}</span>. The current
        browser origin is <span className="font-mono text-xs break-all">{browserOrigin}</span>.
      </p>
      {callbackUrl ? (
        <p className="mt-2 text-sm leading-6">
          Current callback URL: <span className="font-mono text-xs break-all">{callbackUrl}</span>
        </p>
      ) : null}
    </section>
  );
}

function CompactList({
  emptyMessage,
  items,
  title,
}: {
  emptyMessage: string;
  items: Array<{ detail: string; key: string; label: string; value: string }>;
  title: string;
}) {
  return (
    <section className="proof-list">
      <p className="text-sm font-semibold text-[var(--foreground)]">{title}</p>
      {items.length === 0 ? (
        <p className="mt-3 text-sm leading-6 text-[var(--muted)]">{emptyMessage}</p>
      ) : (
        <div className="proof-list-rows">
          {items.map((item) => (
            <div key={item.key} className="proof-list-row">
              <div>
                <p className="proof-list-label">{item.label}</p>
                <p className="proof-list-detail">{item.detail || "—"}</p>
              </div>
              <p className="proof-list-value">{item.value}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function EmptyCopy({ children }: { children: string }) {
  return <p className="text-sm leading-6 text-[var(--muted)]">{children}</p>;
}

function buildRecurringRows(
  habitMerchants: HabitMerchant[],
  subscriptions: SubscriptionAuditItem[],
  currency: string,
): RecurringRow[] {
  return [
    ...habitMerchants.map((habit) => ({
      detail: `${habit.count} recurring hits. Average ${formatCurrency(habit.averageSpend, currency)}.`,
      key: `habit-${habit.label}`,
      label: habit.label,
      monthlySpend: habit.monthlySpend,
      pattern: "habit" as const,
    })),
    ...subscriptions.map((subscription) => ({
      detail: `${subscription.count} recurring hits. Sample amount ${formatCurrency(
        subscription.sampleAmount,
        currency,
      )}.`,
      key: `subscription-${subscription.label}`,
      label: subscription.label,
      monthlySpend: subscription.monthlySpend,
      pattern: "subscription" as const,
    })),
  ]
    .filter((row) => row.monthlySpend > 0)
    .sort((left, right) => right.monthlySpend - left.monthlySpend);
}

function formatCurrency(value: number, currency: string) {
  return new Intl.NumberFormat("en-IE", {
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
    style: "currency",
  }).format(value);
}
