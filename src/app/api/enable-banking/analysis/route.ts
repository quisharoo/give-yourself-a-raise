import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { getWebUserSubject } from "@/lib/auth/web-user";
import { getBankConnection } from "@/lib/connections/store";
import { getClassificationSnapshot } from "@/lib/analysis/rule-store";
import { observeAccountTransactionIdentities } from "@/lib/analysis/identity-observation";
import { dashboardDates, dateRange } from "@/lib/banking/dates";
import { TransactionInputError } from "@/lib/transactions";
import { accountRef } from "@/lib/mcp/transaction-query";
import { analyzeSpending } from "@/lib/analysis/engine";
import {
  EnableBankingError,
  extractPsuHeaders,
  getSessionOverview,
  getAccountDetails,
  hasEnableBankingConfig,
} from "@/lib/enable-banking/client";
import { bankAccountScope, safeBankFailure } from "@/lib/banking/reader";
import { resolveSessionAccounts } from "@/lib/transactions-identity";
import { writeEnableBankingCapture } from "@/lib/enable-banking/local-capture";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  try {
    const subject = await getWebUserSubject(request);
    if (!subject)
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    if (!hasEnableBankingConfig()) {
      return NextResponse.json(
        { error: "Enable Banking is not configured." },
        { status: 503 },
      );
    }
    const connection = await getBankConnection(subject);
    if (!connection) {
      return NextResponse.json(
        { error: "No bank connection found." },
        { status: 404 },
      );
    }
    const sessionId = connection.sessionId;

    const { dateFrom, dateTo } = dashboardDates(request.nextUrl.searchParams);
    let range;
    try {
      range = dateRange(dateFrom, dateTo);
    } catch (error) {
      if (!(error instanceof TransactionInputError)) throw error;
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const psuHeaders = extractPsuHeaders(request.headers);

    const overview = await getSessionOverview(
      sessionId,
      {
        dateFrom,
        dateTo,
        strategy: "default",
      },
      psuHeaders,
    );

    const resolved = resolveSessionAccounts(
      overview.session,
      connection.provider,
      connection.country,
      await Promise.all(
        overview.accounts.map((account) =>
          getAccountDetails(account.accountId, psuHeaders)
            .then((raw) => ({ raw }))
            .catch(() => "unavailable" as const),
        ),
      ),
    );
    const scope = bankAccountScope(connection, resolved);
    overview.accounts.forEach((account, index) => {
      account.stableIdentity = resolved[index].stableIdentity;
      account.legacyStableIdentity = resolved[index].legacyStableIdentity;
      account.classificationAccountRef = accountRef(scope, account.accountId);
      account.classificationAccountAliases = scope.accountAliases[account.accountId];
    });
    const rules = await getClassificationSnapshot(subject);
    await observeAccountTransactionIdentities(overview.accounts, rules);
    const analysis = analyzeSpending(overview.accounts, {
      rules,
      windowDays: range.windowDays,
    });

    await Promise.all([
      writeEnableBankingCapture("analysis-input-overview", {
        data: overview,
        meta: {
          accountCount: overview.accounts.length,
          dateFrom,
          dateTo,
        },
      }),
      writeEnableBankingCapture("analysis-output", {
        data: analysis,
        meta: {
          accountCount: analysis.accountCount,
          dateFrom,
          dateTo,
          primaryCurrency: analysis.currencySummary.primaryCurrency,
        },
      }),
    ]);

    return NextResponse.json(analysis, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof EnableBankingError) {
      return NextResponse.json(
        {
          error: safeBankFailure(error).message,
        },
        { status: error.status ?? 500 },
      );
    }

    return NextResponse.json(
      {
        error: "Unexpected error while generating the action brief.",
      },
      { status: 500 },
    );
  }
}
