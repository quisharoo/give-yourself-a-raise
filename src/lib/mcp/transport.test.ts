import { syntheticPersistence } from "./fixtures";
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { EnableBankingTransaction } from "../enable-banking/types.ts";
import { createMcpServer, type McpBankDependencies } from "./tools.ts";

const range = { date_from: "2026-01-01", date_to: "2026-02-01" };
function syntheticBank() {
  const calls: Array<{ accountId: string; query: unknown }> = [];
  const rows: EnableBankingTransaction[] = Array.from(
    { length: 60 },
    (_, i) => ({
      booking_date: "2026-01-15",
      creditor: { name: "Coffee kiosk" },
      credit_debit_indicator: "DBIT",
      entry_reference: `private-entry-${i}`,
      status: i === 59 ? "PDNG" : "BOOK",
      transaction_amount: { amount: "0.10", currency: "EUR" },
    }),
  );
  const dependencies: McpBankDependencies = {
    ...syntheticPersistence(),
    getBankConnection: async (subject) =>
      subject === "disconnected"
        ? null
        : {
            connectionId: "synthetic-generation",
            connectedAt: "2026-01-01",
            consentExpiresAt: null,
            country: "IE",
            provider: "Synthetic",
            sessionId: `server-session-${subject}`,
            subject,
          },
    getSession: async () => ({
      accounts: [
        { uid: "private-account-one", iban: "private-iban" },
        { uid: "private-account-two" },
      ],
    }),
    getAccountDetails: async () => ({
      cash_account_type: "CARD",
      currency: "EUR",
    }),
    getAccountBalances: async () => [
      { balance_amount: { amount: "10.00", currency: "EUR" } },
    ],
    getAllAccountTransactions: async (accountId, query) => {
      calls.push({ accountId, query });
      return rows;
    },
  };
  return { dependencies, calls };
}

async function invoke(
  dependencies: McpBankDependencies,
  method: string,
  params: Record<string, unknown>,
  subject = "owner",
  scopes?: readonly string[],
) {
  const server = createMcpServer(
    subject,
    "http://localhost",
    dependencies,
    scopes,
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    sessionIdGenerator: undefined,
  });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    assert.equal(response.status, 200);
    const body = z
      .object({ result: z.record(z.string(), z.unknown()) })
      .parse(await response.json());
    return body.result;
  } finally {
    await server.close();
  }
}

const structured = z.object({
  structuredContent: z.record(z.string(), z.unknown()),
});
function content(result: Record<string, unknown>) {
  return structured.parse(result).structuredContent;
}
async function call(
  deps: McpBankDependencies,
  name: string,
  args: Record<string, unknown>,
  subject?: string,
) {
  return invoke(deps, "tools/call", { name, arguments: args }, subject);
}

test("contract discovery must match the granted tools/list without reading bank or stored data", async () => {
  const dependencies = new Proxy(syntheticBank().dependencies, {
    get: (_, key) => assert.fail("Discovery accessed " + String(key)),
  });
  for (const scopes of [["read:bank_data"], ["read:bank_data", "write:classifications"]]) {
    const listed = await invoke(dependencies, "tools/list", {}, "owner", scopes);
    const result = await invoke(dependencies, "tools/call", {
      name: "get_connection_status", arguments: { contract_only: true },
    }, "owner", scopes);
    const contract = z.object({
      tools: z.record(z.string(), z.array(z.string())),
      choices: z.record(z.string(), z.array(z.string())),
    }).parse(content(result).contract);
    const granted = z.array(z.object({
      name: z.string(), inputSchema: z.object({
        properties: z.record(z.string(), z.object({ enum: z.array(z.string()).optional() })).optional(),
        anyOf: z.array(z.object({ properties: z.record(z.string(), z.unknown()) })).optional(),
      }),
    })).parse(listed.tools);
    assert.deepEqual(Object.keys(contract.tools), granted.map((tool) => tool.name));
    for (const { name, inputSchema } of granted) {
      const fields = [inputSchema, ...inputSchema.anyOf ?? []].flatMap((item) => Object.keys(item.properties ?? {}));
      assert.deepEqual(contract.tools[name], [...new Set(fields)].sort());
      for (const [key, spec] of Object.entries(inputSchema.properties ?? {})) {
        if (spec.enum) assert.deepEqual(contract.choices[name + "." + key], spec.enum);
      }
    }
    assert.ok(contract.choices["get_transaction_breakdown.group_by"].length);
    assert.equal("set_transaction_override.flow_kind" in contract.choices, scopes.length === 2);
    assert.ok(Object.keys(contract.choices).every((key) => key.split(".")[0] in contract.tools));
  }
});

test("real MCP initialize/list/call carries account selection, exact whole-result totals and paging", async () => {
  const { dependencies, calls } = syntheticBank();
  const initialized = await invoke(dependencies, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "synthetic-test", version: "1" },
  });
  assert.deepEqual(initialized.serverInfo, {
    name: "give-yourself-a-raise",
    version: "0.1.0",
  });
  const listed = await invoke(dependencies, "tools/list", {});
  assert.equal(z.array(z.unknown()).parse(listed.tools).length, 10);
  const summary = content(
    await call(dependencies, "get_account_summary", range),
  );
  const accounts = z
    .array(z.object({ account_ref: z.string() }))
    .parse(summary.accounts);
  const account_refs = [accounts[0].account_ref];
  calls.length = 0;
  const first = content(
    await call(dependencies, "find_transactions", {
      ...range,
      account_refs,
      limit: 50,
    }),
  );
  assert.equal(first.matched_count, 59);
  assert.ok(z.array(z.unknown()).parse(first.transactions).length <= 50);
  assert.equal(first.page_limited_by_size, true);
  assert.deepEqual(first.totals, [
    { currency: "EUR", count: 59, debit: "5.90", credit: "0", net: "-5.90" },
  ]);
  assert.deepEqual(
    calls.map(({ accountId }) => accountId),
    ["private-account-one"],
  );
  const second = content(
    await call(dependencies, "find_transactions", {
      cursor: first.next_cursor,
    }),
  );
  const found = [
    ...z
      .array(z.object({ transaction_ref: z.string() }))
      .parse(first.transactions),
    ...z
      .array(z.object({ transaction_ref: z.string() }))
      .parse(second.transactions),
  ];
  let next = second.next_cursor;
  while (typeof next === "string") {
    const page = content(
      await call(dependencies, "find_transactions", { cursor: next }),
    );
    found.push(
      ...z
        .array(z.object({ transaction_ref: z.string() }))
        .parse(page.transactions),
    );
    next = page.next_cursor;
  }
  assert.equal(next, null);
  assert.equal(found.length, 59);
  assert.equal(new Set(found.map((row) => row.transaction_ref)).size, 59);
  const totals = content(
    await call(dependencies, "get_transaction_totals", {
      ...range,
      account_refs,
    }),
  );
  assert.deepEqual(totals.totals, first.totals);
  assert.equal("transactions" in totals, false);
  for (const output of [summary, first, second, totals]) {
    assert.doesNotMatch(
      JSON.stringify(output),
      /private-account|private-iban|private-entry|server-session/,
    );
  }
});

test("MCP status and account isolation reject bad selectors without leaking private provider errors", async () => {
  const { dependencies, calls } = syntheticBank();
  const summary = content(
    await call(dependencies, "get_account_summary", range),
  );
  const account_ref = z
    .array(z.object({ account_ref: z.string() }))
    .parse(summary.accounts)[0].account_ref;
  calls.length = 0;
  const forbidden = await call(
    dependencies,
    "get_transaction_totals",
    { ...range, account_refs: [account_ref] },
    "another-user",
  );
  assert.equal(forbidden.isError, true);
  assert.equal(calls.length, 0);
  const pending = content(
    await call(dependencies, "get_transaction_totals", {
      ...range,
      account_refs: [account_ref],
      status: "PDNG",
    }),
  );
  assert.equal(pending.matched_count, 1);
  assert.deepEqual(calls[0], {
    accountId: "private-account-one",
    query: {
      dateFrom: "2026-01-01",
      dateTo: "2026-02-01",
      windowDays: 31,
      transactionStatus: "PDNG",
    },
  });
  calls.length = 0;
  await call(dependencies, "get_transaction_totals", {
    ...range,
    status: "all",
  });
  assert.ok(
    calls.every(
      ({ query }) => !JSON.stringify(query).includes("transactionStatus"),
    ),
  );
  calls.length = 0;
  await call(dependencies, "get_transaction_totals", {
    ...range,
    status: "UNKNOWN",
  });
  assert.ok(
    calls.every(
      ({ query }) => !JSON.stringify(query).includes("transactionStatus"),
    ),
  );
  const failingDeps = {
    ...dependencies,
    getSession: async () => {
      throw new Error("private-account-one private-provider-key");
    },
  };
  const failed = await call(failingDeps, "find_transactions", range);
  assert.equal(failed.isError, true);
  assert.doesNotMatch(
    JSON.stringify(failed),
    /private-account|private-provider-key/,
  );
});

test("MCP summary and period comparison expose BOOK-only monthly estimates with excluded counts", async () => {
  const { dependencies } = syntheticBank();
  const summary = content(
    await call(dependencies, "summarize_spending", range),
  );
  assert.match(String(summary.estimate), /Monthly projections/);
  assert.equal(
    z
      .object({ excluded_non_booked_transactions: z.number() })
      .parse(summary.debug_counts).excluded_non_booked_transactions,
    2,
  );
  const compared = content(
    await call(dependencies, "compare_spending_periods", {
      current_from: "2026-01-01",
      current_to: "2026-02-01",
      previous_from: "2026-01-01",
      previous_to: "2026-02-01",
    }),
  );
  assert.equal(compared.discretionary_monthly_change, 0);
  const current = z
    .object({
      analysis: z.object({
        debug_counts: z.object({
          excluded_non_booked_transactions: z.number(),
        }),
      }),
    })
    .parse(compared.current);
  assert.equal(
    current.analysis.debug_counts.excluded_non_booked_transactions,
    2,
  );
});

test("MCP status corrects legacy fabricated expiry using provider consent without fetching transactions", async () => {
  const { dependencies, calls } = syntheticBank();
  const saved: Array<string | null> = [];
  const expires = new Date(Date.now() + 5 * 86400000).toISOString();
  dependencies.updateConsentExpiry = async (_connection, expiry) => {
    saved.push(expiry);
  };
  dependencies.getSession = async () => ({
    accounts: ["private-account-one"],
    access: { valid_until: expires },
  });
  const status = content(await call(dependencies, "get_connection_status", {}));
  assert.equal(status.consent_expires_at, expires);
  assert.equal(
    z.object({ state: z.string() }).parse(status.consent).state,
    "expiring",
  );
  assert.deepEqual(saved, [expires]);
  assert.equal(calls.length, 0);
  dependencies.getSession = async () => ({
    accounts: [],
    access: { valid_until: "invalid" },
  });
  const unknown = content(
    await call(dependencies, "get_connection_status", {}),
  );
  assert.equal(unknown.consent_expires_at, null);
  assert.deepEqual(saved, [expires, null]);
});
test("MCP expired consent blocks all bank-data tools and returns safe structured reconnect errors", async () => {
  const { dependencies, calls } = syntheticBank();
  dependencies.getSession = async () => ({
    accounts: ["private-account-one"],
    access: { valid_until: "2020-01-01T00:00:00Z" },
  });
  for (const name of [
    "get_account_summary",
    "find_transactions",
    "get_transaction_totals",
    "summarize_spending",
    "compare_spending_periods",
    "get_recurring_transactions",
    "get_transaction_breakdown",
    "preview_classification_rule",
  ]) {
    const result = await call(dependencies, name, range);
    assert.equal(result.isError, true);
    assert.deepEqual(content(result).error, {
      code: "consent_expired",
      message: "Bank consent has expired. Reconnect your bank.",
      reconnect_url: "http://localhost/",
    });
  }
  assert.equal(calls.length, 0);
});
test("MCP recognizes early provider expiry at session and transaction stages without conflating unrelated 401s", async () => {
  const { EnableBankingError } = await import("../enable-banking/client");
  for (const stage of ["session", "transactions"] as const)
    for (const providerCode of ["EXPIRED_SESSION", "INVALID_SIGNATURE"]) {
      const { dependencies } = syntheticBank();
      const fail = async () => {
        throw new EnableBankingError(
          "private-iban private-account private-provider-key",
          401,
          { error: providerCode, message: "private-session" },
        );
      };
      if (stage === "session") dependencies.getSession = fail;
      else dependencies.getAllAccountTransactions = fail;
      const result = await call(dependencies, "get_transaction_totals", range);
      assert.equal(result.isError, true);
      assert.equal(
        z.object({ code: z.string() }).parse(content(result).error).code,
        providerCode === "EXPIRED_SESSION"
          ? "consent_expired"
          : "bank_unavailable",
      );
      assert.doesNotMatch(
        JSON.stringify(result),
        /private-|INVALID_SIGNATURE|EXPIRED_SESSION/,
      );
    }
});
test("MCP persists independent account/resource outcomes, preserves prior success after failure and distinguishes empty success", async () => {
  const { dependencies } = syntheticBank();
  await call(dependencies, "get_account_summary", range);
  const initial = content(
    await call(dependencies, "get_connection_status", {}),
  );
  const schema = z.array(
    z.object({
      account_ref: z.string(),
      resource: z.string(),
      last_result: z.string(),
      last_success: z
        .object({
          completed_at: z.string(),
          returned_count: z.number(),
          latest_booked_transaction_date: z.string().nullable(),
        })
        .nullable(),
    }),
  );
  const old = schema.parse(initial.data_status);
  assert.equal(old.length, 4);
  dependencies.getAllAccountTransactions = async (accountId) => {
    if (accountId === "private-account-one")
      throw new Error("private provider failed on later page");
    return [];
  };
  const failed = await call(dependencies, "get_transaction_totals", range);
  assert.equal(failed.isError, true);
  assert.equal("totals" in content(failed), false);
  const after = schema.parse(content(failed).data_status);
  const failedTx = after.find(
    (row) => row.resource === "transactions" && row.last_result === "failed",
  )!;
  const emptyTx = after.find(
    (row) => row.resource === "transactions" && row.last_result === "success",
  )!;
  assert.deepEqual(
    failedTx.last_success,
    old.find(
      (row) =>
        row.account_ref === failedTx.account_ref &&
        row.resource === "transactions",
    )!.last_success,
  );
  assert.equal(emptyTx.last_success!.returned_count, 0);
  assert.equal(emptyTx.last_success!.latest_booked_transaction_date, null);
  assert.deepEqual(
    after.filter((row) => row.resource === "balances"),
    [],
  );
  const beforeStatus = await dependencies.getAccountFetchObservations(
    (await dependencies.getBankConnection("owner"))!,
  );
  assert.deepEqual(
    schema.parse(beforeStatus).filter((row) => row.resource === "balances"),
    old.filter((row) => row.resource === "balances"),
  );
  dependencies.getAllAccountTransactions = async () => {
    throw new Error("Status must not fetch transactions");
  };
  const persisted = content(
    await call(dependencies, "get_connection_status", {}),
  );
  assert.deepEqual(persisted.data_status, beforeStatus);
});
test("MCP rejects invalid bank dates and amounts before recording success", async () => {
  for (const bad of [
    { booking_date: "2026-02-30", amount: "1" },
    { booking_date: "2026-01-01", amount: "1e9" },
    {
      booking_date: null,
      value_date: null,
      transaction_date: null,
      amount: "1",
    },
    { booking_date: "2026-01-01", value_date: "not-a-date", amount: "1" },
    { booking_date: "2026-01-01", transaction_date: "2026-02-30", amount: "1" },
  ]) {
    const { dependencies } = syntheticBank();
    dependencies.getAllAccountTransactions = async () => [
      {
        status: "BOOK",
        booking_date: bad.booking_date,
        value_date: bad.value_date,
        transaction_date: bad.transaction_date,
        credit_debit_indicator: "DBIT",
        transaction_amount: { amount: bad.amount, currency: "EUR" },
      },
    ];
    const failed = await call(dependencies, "find_transactions", range);
    assert.equal(failed.isError, true);
    assert.equal(
      z.object({ code: z.string() }).parse(content(failed).error).code,
      "invalid_bank_data",
    );
    assert.ok(
      z
        .array(z.object({ last_result: z.string(), last_success: z.null() }))
        .parse(content(failed).data_status)
        .every((row) => row.last_result === "failed"),
    );
  }
});
test("MCP summary and search accept nullable provider dates with exact values and successful coverage", async () => {
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account-one"] });
  dependencies.getAccountBalances = async () => [
    {
      balance_amount: { amount: "9007199254740993.12345", currency: "EUR" },
      reference_date: "2026-01-31",
      last_change_date_time: null,
    },
  ];
  dependencies.getAllAccountTransactions = async () =>
    [
      {
        booking_date: "2026-01-15",
        value_date: "2026-01-14",
        transaction_date: null,
      },
      { booking_date: "2026-01-16", value_date: null, transaction_date: null },
      { booking_date: null, value_date: "2026-01-17", transaction_date: null },
      { booking_date: null, value_date: null, transaction_date: "2026-01-18" },
    ].map((dates, index) => ({
      ...dates,
      status: "BOOK",
      credit_debit_indicator: index === 3 ? "CRDT" : "DBIT",
      entry_reference: `private-null-date-${index}`,
      transaction_amount: {
        amount: ["0.10", "0.20", "0.30", "1.00"][index],
        currency: "EUR",
      },
    }));
  const summaryResult = await call(dependencies, "get_account_summary", range);
  assert.notEqual(summaryResult.isError, true);
  const summary = content(summaryResult);
  const [account] = z
    .array(
      z.object({
        transaction_count: z.number(),
        balances: z.array(z.record(z.string(), z.unknown())),
      }),
    )
    .parse(summary.accounts);
  assert.equal(account.transaction_count, 4);
  assert.deepEqual(account.balances, [
    {
      amount_decimal: "9007199254740993.12345",
      currency: "EUR",
      type: null,
      reference_date: "2026-01-31",
      last_change_date_time: null,
    },
  ]);
  const searchResult = await call(dependencies, "find_transactions", range);
  assert.notEqual(searchResult.isError, true);
  const search = content(searchResult);
  assert.equal(search.matched_count, 4);
  assert.deepEqual(search.totals, [
    { currency: "EUR", count: 4, debit: "0.60", credit: "1.00", net: "0.40" },
  ]);
  assert.deepEqual(
    z
      .array(z.object({ date: z.string(), amount_decimal: z.string() }))
      .parse(search.transactions)
      .sort((left, right) => left.date.localeCompare(right.date)),
    [
      { date: "2026-01-15", amount_decimal: "-0.10" },
      { date: "2026-01-16", amount_decimal: "-0.20" },
      { date: "2026-01-17", amount_decimal: "-0.30" },
      { date: "2026-01-18", amount_decimal: "1.00" },
    ],
  );
  for (const output of [summary, search]) {
    const statuses = z
      .array(
        z.object({
          resource: z.string(),
          last_result: z.literal("success"),
          last_success: z.object({
            returned_count: z.number(),
            pagination_complete: z.literal(true),
            earliest_transaction_date: z.string().nullable(),
            latest_transaction_date: z.string().nullable(),
            latest_booked_transaction_date: z.string().nullable(),
          }),
        }),
      )
      .parse(output.data_status);
    assert.equal(statuses.length, output === summary ? 2 : 1);
    assert.deepEqual(
      statuses.find((row) => row.resource === "transactions")?.last_success,
      {
        returned_count: 4,
        pagination_complete: true,
        earliest_transaction_date: "2026-01-15",
        latest_transaction_date: "2026-01-18",
        latest_booked_transaction_date: "2026-01-18",
      },
    );
    assert.equal(
      statuses.find((row) => row.resource === "balances")?.last_success
        .returned_count,
      output === summary ? 1 : undefined,
    );
  }
});
test("MCP malformed non-null balance dates fail without successful balance coverage", async () => {
  for (const dates of [
    { reference_date: "2026-02-30", last_change_date_time: null },
    { reference_date: null, last_change_date_time: "not-a-timestamp" },
  ]) {
    const { dependencies } = syntheticBank();
    dependencies.getAccountBalances = async () => [
      {
        balance_amount: { amount: "10.00", currency: "EUR" },
        ...dates,
      },
    ];
    const failed = await call(dependencies, "get_account_summary", range);
    assert.equal(failed.isError, true);
    assert.equal(
      z.object({ code: z.string() }).parse(content(failed).error).code,
      "invalid_bank_data",
    );
    const balances = z
      .array(
        z.object({
          resource: z.string(),
          last_result: z.string(),
          last_success: z.unknown(),
        }),
      )
      .parse(content(failed).data_status)
      .filter((row) => row.resource === "balances");
    assert.equal(balances.length, 2);
    assert.ok(
      balances.every(
        (row) => row.last_result === "failed" && row.last_success === null,
      ),
    );
  }
});
test("MCP exact balances preserve large fractional decimals and provider as-of values", async () => {
  const { dependencies } = syntheticBank();
  dependencies.getAccountBalances = async () => [
    {
      balance_amount: { amount: "9007199254740993.12345", currency: "EUR" },
      reference_date: "2026-01-31",
      last_change_date_time: "2026-01-31T12:00:00Z",
      balance_type: "CLBD",
    },
  ];
  const summary = content(
    await call(dependencies, "get_account_summary", range),
  );
  const balances = z
    .array(z.object({ balances: z.array(z.record(z.string(), z.unknown())) }))
    .parse(summary.accounts)[0].balances;
  assert.deepEqual(balances[0], {
    amount_decimal: "9007199254740993.12345",
    currency: "EUR",
    type: "CLBD",
    reference_date: "2026-01-31",
    last_change_date_time: "2026-01-31T12:00:00Z",
  });
  assert.equal("amount" in balances[0], false);
});
test("MCP caps complete compact snake_case pages by bytes and retains opt-in full evidence", async () => {
  const { dependencies } = syntheticBank();
  const compact = await call(dependencies, "find_transactions", range);
  const rows = z
    .array(z.record(z.string(), z.unknown()))
    .parse(content(compact).transactions);
  assert.ok(rows.length > 0 && rows.length <= 50);
  assert.equal(content(compact).page_limited_by_size, true);
  assert.equal("raw_descriptor" in rows[0], false);
  assert.equal("amount" in rows[0], false);
  const full = await call(dependencies, "find_transactions", {
    ...range,
    detail: "full",
  });
  const fullRows = z
    .array(z.record(z.string(), z.unknown()))
    .parse(content(full).transactions);
  assert.equal(fullRows[0].raw_descriptor, "Coffee kiosk");
  assert.ok(fullRows[0].classification_reason);
  const compactBytes = Buffer.byteLength(JSON.stringify(compact));
  const fullBytes = Buffer.byteLength(JSON.stringify(full));
  assert.ok(
    compactBytes < 36000,
    `compact MCP payload was ${compactBytes} bytes`,
  );
  assert.ok(fullBytes < 36000, `full MCP payload was ${fullBytes} bytes`);
  assert.ok(fullRows.length < rows.length);
  function checkKeys(value: unknown) {
    if (Array.isArray(value)) {
      for (const child of value) checkKeys(child);
      return;
    }
    if (value && typeof value === "object")
      for (const [key, child] of Object.entries(value)) {
        assert.doesNotMatch(key, /[a-z][A-Z]/);
        checkKeys(child);
      }
  }
  checkKeys(content(compact));
  checkKeys(content(full));
  console.log(
    JSON.stringify({
      fixture: "synthetic_compact_50",
      compact_bytes: compactBytes,
      full_bytes: fullBytes,
    }),
  );
});

test("one fixture produces the same owner/project totals across search, totals, summary and comparison", async () => {
  const { INITIAL_OWNER_RULES } = await import("../analysis/rule-store");
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account-one"] });
  dependencies.listFinancialRules = async (subject) =>
    subject === "owner" ? INITIAL_OWNER_RULES : [];
  const examples: Array<[string, string, "CRDT" | "DBIT", string]> = [
    ["Awx*JoinBrands", "20.10", "DBIT", "CARD_PAYMENT"],
    ["Join Brands", "10.20", "DBIT", "CARD_PAYMENT"],
    ["Join Brands", "0.00", "DBIT", "CARD_PAYMENT"],
    ["Apple Distribution International", "100.00", "CRDT", "TOPUP"],
    ["Apple Distribution", "25.25", "CRDT", "TOPUP"],
    ["Apple.com/bill", "19.99", "DBIT", "CARD_PAYMENT"],
    ["Apple.com/bill", "9.990", "DBIT", "CARD_PAYMENT"],
    ["Amazon*marketplace", "50", "DBIT", "CARD_PAYMENT"],
    ["From Instant Access Savings", "500", "CRDT", "TRANSFER"],
  ];
  dependencies.getAllAccountTransactions = async () =>
    examples.map(([merchant, amount, direction, code], index) => ({
      booking_date: "2026-01-15",
      status: "BOOK",
      creditor: { name: merchant },
      debtor: { name: merchant },
      credit_debit_indicator: direction,
      bank_transaction_code: { code, sub_code: null },
      entry_reference: `private-reference-${index}`,
      transaction_amount: { amount, currency: "EUR" },
    }));
  const filters = { purpose: "business", project: "INCREMNT", currency: "EUR" };
  const found = content(
    await call(dependencies, "find_transactions", { ...range, ...filters }),
  );
  assert.equal(found.matched_count, 6);
  assert.deepEqual(found.totals, [
    {
      currency: "EUR",
      count: 6,
      debit: "50.29",
      credit: "125.25",
      net: "74.96",
    },
  ]);
  assert.deepEqual(found.classified_totals, [
    {
      currency: "EUR",
      expense: "50.29",
      income: "0",
      revenue: "125.25",
      refund: "0",
      transfer: "0",
      unknown: "0",
    },
  ]);
  const totals = content(
    await call(dependencies, "get_transaction_totals", {
      ...range,
      ...filters,
    }),
  );
  const summary = content(
    await call(dependencies, "summarize_spending", { ...range, ...filters }),
  );
  const comparison = content(
    await call(dependencies, "compare_spending_periods", {
      ...filters,
      current_from: range.date_from,
      current_to: range.date_to,
      previous_from: range.date_from,
      previous_to: range.date_to,
    }),
  );
  const current = z.record(z.string(), z.unknown()).parse(comparison.current);
  const previous = z.record(z.string(), z.unknown()).parse(comparison.previous);
  for (const result of [totals, summary, current, previous]) {
    assert.deepEqual(result.totals, found.totals);
    assert.deepEqual(result.classified_totals, found.classified_totals);
  }
  const compactRows = z
    .array(z.object({ transaction_ref: z.string() }))
    .parse(found.transactions);
  const full = content(
    await call(dependencies, "find_transactions", {
      ...range,
      ...filters,
      detail: "full",
    }),
  );
  const fullRows = z
    .array(
      z.object({
        transaction_ref: z.string(),
        zero_amount: z.boolean(),
        purpose: z.string(),
        project: z.string(),
        flow_kind: z.string(),
      }),
    )
    .parse(full.transactions);
  assert.deepEqual(
    fullRows.map((row) => row.transaction_ref),
    compactRows.map((row) => row.transaction_ref),
  );
  const zero = fullRows.filter((row) => row.zero_amount);
  assert.equal(zero.length, 1);
  assert.equal(zero[0].purpose, "business");
  assert.equal(zero[0].project, "INCREMNT");
  assert.equal(zero[0].flow_kind, "expense");
  const byRaw = content(
    await call(dependencies, "find_transactions", {
      ...range,
      merchant: "Awx*JoinBrands",
      detail: "full",
    }),
  );
  assert.equal(byRaw.matched_count, 1);
  const rows = z
    .array(z.record(z.string(), z.unknown()))
    .parse(byRaw.transactions);
  assert.equal(rows[0].merchant, "Join Brands");
  assert.equal(rows[0].raw_descriptor, "Awx*JoinBrands");
  const other = content(
    await call(
      dependencies,
      "find_transactions",
      { ...range, purpose: "business" },
      "another-user",
    ),
  );
  assert.equal(other.matched_count, 0);
  const inspected = content(
    await call(dependencies, "list_classification_rules", {}),
  );
  assert.deepEqual(inspected.rules, INITIAL_OWNER_RULES);
});
test("MCP transaction references survive rule changes while old paging cursors are rejected", async () => {
  const { INITIAL_OWNER_RULES } = await import("../analysis/rule-store");
  const { dependencies } = syntheticBank();
  const first = content(
    await call(dependencies, "find_transactions", { ...range, limit: 1 }),
  );
  const before = z
    .array(z.object({ transaction_ref: z.string() }))
    .parse(first.transactions)[0].transaction_ref;
  dependencies.listFinancialRules = async () => INITIAL_OWNER_RULES;
  const expired = await call(dependencies, "find_transactions", {
    cursor: first.next_cursor,
  });
  assert.equal(expired.isError, true);
  const restarted = content(
    await call(dependencies, "find_transactions", { ...range, limit: 1 }),
  );
  assert.equal(
    z
      .array(z.object({ transaction_ref: z.string() }))
      .parse(restarted.transactions)[0].transaction_ref,
    before,
  );
});
test("MCP recurring results honor canonical owner filters, evidence coverage and bounded paging", async () => {
  const { INITIAL_OWNER_RULES } = await import("../analysis/rule-store");
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account-one"] });
  dependencies.listFinancialRules = async () => INITIAL_OWNER_RULES;
  const today = new Date().toISOString().slice(0, 10);
  dependencies.getAllAccountTransactions = async () =>
    ["2026-08-01", "2026-09-01", "2026-10-01"].flatMap((date, index) =>
      ["Awx*JoinBrands", "Amazon Prime"].map((merchant) => ({
        status: "BOOK",
        booking_date: date,
        credit_debit_indicator: "DBIT",
        creditor: { name: merchant },
        transaction_amount: {
          amount: index === 2 ? "10.99" : "9.99",
          currency: "EUR",
        },
      })),
    );
  const request = {
    date_from: "2026-08-01",
    date_to: today,
    purpose: "business",
    project: "INCREMNT",
    currency: "EUR",
  };
  const output = content(
    await call(dependencies, "get_recurring_transactions", request),
  );
  const recurring = z
    .array(z.record(z.string(), z.unknown()))
    .parse(output.recurring);
  assert.equal(recurring.length, 1);
  assert.equal(recurring[0].merchant, "Join Brands");
  assert.equal(recurring[0].cadence, "monthly");
  assert.equal(recurring[0].charge_state, "overdue_not_observed");
  assert.equal(recurring[0].provider_history_complete, "unknown");
  const historical = content(
    await call(dependencies, "get_recurring_transactions", {
      ...request,
      date_to: "2026-10-31",
    }),
  );
  assert.equal(
    z
      .array(z.object({ overdue_not_observed: z.null() }))
      .parse(historical.recurring).length,
    1,
  );
  const paged = content(
    await call(dependencies, "get_recurring_transactions", {
      date_from: "2026-08-01",
      date_to: today,
      limit: 1,
    }),
  );
  assert.equal(z.array(z.unknown()).parse(paged.recurring).length, 1);
  assert.equal(paged.matched_count, 2);
  assert.equal(paged.next_offset, 1);
});
test("MCP discards data from a connection replaced while its fetch was running", async () => {
  const { dependencies } = syntheticBank();
  const original = dependencies.getBankConnection;
  let replaced = false;
  dependencies.getBankConnection = async (subject) => {
    const result = await original(subject);
    return result && replaced
      ? { ...result, connectionId: "replacement-generation" }
      : result;
  };
  dependencies.getAllAccountTransactions = async () => {
    replaced = true;
    return [];
  };
  const result = await call(dependencies, "get_transaction_totals", range);
  assert.equal(result.isError, true);
  assert.equal(
    z.object({ code: z.string() }).parse(content(result).error).code,
    "connection_changed",
  );
});
test("MCP discards provider session status when a reconnect replaces the connection", async () => {
  const { dependencies } = syntheticBank();
  const original = dependencies.getBankConnection;
  let replaced = false;
  dependencies.getBankConnection = async (subject) => {
    const result = await original(subject);
    return result && replaced
      ? {
          ...result,
          connectionId: "replacement-generation",
          connectedAt: "2026-11-13",
        }
      : result;
  };
  dependencies.getSession = async () => {
    replaced = true;
    return {
      accounts: ["private-account-one"],
      access: { valid_until: "2027-02-01T00:00:00Z" },
    };
  };
  const result = await call(dependencies, "get_connection_status", {});
  assert.equal(result.isError, true);
  assert.equal(
    z.object({ code: z.string() }).parse(content(result).error).code,
    "connection_changed",
  );
  assert.equal(content(result).consent, undefined);
});
test("MCP historical recurrence cannot borrow coverage from a concurrent newer read", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date("2026-11-13T12:00:00Z"),
  });
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account-one"] });
  let releaseHistorical!: (rows: EnableBankingTransaction[]) => void;
  const historicalRows = new Promise<EnableBankingTransaction[]>((resolve) => {
    releaseHistorical = resolve;
  });
  let historicalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    historicalStarted = resolve;
  });
  const charge = (date: string): EnableBankingTransaction => ({
    status: "BOOK",
    booking_date: date,
    credit_debit_indicator: "DBIT",
    creditor: { name: "Recurring service" },
    transaction_amount: { amount: "10.00", currency: "EUR" },
  });
  dependencies.getAllAccountTransactions = async (_accountId, query) => {
    if (query?.dateTo === "2026-10-31") {
      historicalStarted();
      return historicalRows;
    }
    return [charge("2026-11-01")];
  };
  const historical = call(dependencies, "get_recurring_transactions", {
    date_from: "2026-08-01",
    date_to: "2026-10-31",
  });
  await started;
  try {
    const newer = content(
      await call(dependencies, "find_transactions", {
        date_from: "2026-11-01",
        date_to: "2026-11-13",
      }),
    );
    assert.equal(newer.matched_count, 1);
  } finally {
    releaseHistorical([
      charge("2026-08-01"),
      charge("2026-09-01"),
      charge("2026-10-01"),
    ]);
  }
  const output = content(await historical);
  const [recurring] = z
    .array(z.record(z.string(), z.unknown()))
    .parse(output.recurring);
  assert.equal(recurring.next_expected_date, "2026-11-01");
  assert.equal(recurring.overdue_not_observed, null);
  assert.equal(recurring.charge_state, "insufficient_evidence");
  assert.equal(recurring.evidence_reason, "insufficient_date_coverage");
  const [status] = z
    .array(
      z.object({
        last_success: z.object({
          date_to: z.string(),
          latest_booked_transaction_date: z.string(),
        }),
      }),
    )
    .parse(output.data_status);
  assert.equal(status.last_success.date_to, "2026-11-13");
  assert.equal(
    status.last_success.latest_booked_transaction_date,
    "2026-11-01",
  );
});

test("MCP account summary rejects a connection replaced during account details", async () => {
  const { dependencies } = syntheticBank();
  const getConnection = dependencies.getBankConnection;
  let replaced = false;
  dependencies.getBankConnection = async (subject) => {
    const connection = await getConnection(subject);
    return connection && replaced
      ? { ...connection, connectionId: "new-generation" }
      : connection;
  };
  dependencies.getAccountDetails = async () => {
    replaced = true;
    return { cash_account_type: "CARD", currency: "EUR" };
  };
  const result = await call(dependencies, "get_account_summary", range);
  assert.equal(result.isError, true);
  assert.equal(
    z.object({ code: z.string() }).parse(content(result).error).code,
    "connection_changed",
  );
  assert.equal(content(result).accounts, undefined);
});

for (const name of ["get_connection_status", "find_transactions"])
  test(`MCP ${name} rejects a connection replaced during observation lookup`, async () => {
    const { dependencies } = syntheticBank();
    const getConnection = dependencies.getBankConnection;
    let replaced = false;
    dependencies.getBankConnection = async (subject) => {
      const connection = await getConnection(subject);
      return connection && replaced
        ? { ...connection, connectionId: "new-generation" }
        : connection;
    };
    dependencies.getAccountFetchObservations = async () => {
      replaced = true;
      return [];
    };
    const result = await call(
      dependencies,
      name,
      name === "find_transactions" ? range : {},
    );
    assert.equal(result.isError, true);
    assert.equal(
      z.object({ code: z.string() }).parse(content(result).error).code,
      "connection_changed",
    );
    assert.equal(content(result).consent, undefined);
  });

test("classification writes enforce their scope before storage and work without bank consent", async () => {
  const { dependencies } = syntheticBank();
  const { INITIAL_OWNER_RULES } = await import("../analysis/rule-store");
  const writes: string[] = [];
  dependencies.getBankConnection = async () => {
    throw new Error("Classification tools must not read a bank connection");
  };
  dependencies.upsertFinancialRule = async (_subject, rule) => {
    writes.push("upsert");
    return (
      await import("../analysis/classification")
    ).financialRuleSchema.parse(rule);
  };
  dependencies.deleteFinancialRule = async () => {
    writes.push("delete");
    return true;
  };
  dependencies.setTransactionOverride = async (_subject, raw) => {
    writes.push("override");
    return (
      await import("../analysis/classification")
    ).transactionOverrideSchema.parse(raw);
  };
  const inputs = [
    ["upsert_classification_rule", INITIAL_OWNER_RULES[0]],
    ["delete_classification_rule", { id: "owner-render" }],
    [
      "set_transaction_override",
      {
        transaction_ref: `txn_${"a".repeat(43)}`,
        purpose: "business",
        project: "INCREMNT",
        flow_kind: "expense",
      },
    ],
  ] as const;
  for (const [name, args] of inputs) {
    const denied = await invoke(dependencies, "tools/call", {
      name,
      arguments: args,
    });
    assert.equal(denied.isError, true);
    assert.equal(
      z
        .object({ error: z.object({ code: z.literal("insufficient_scope") }) })
        .parse(content(denied)).error.code,
      "insufficient_scope",
    );
  }
  assert.deepEqual(writes, []);
  for (const [name, args] of inputs) {
    const allowed = await invoke(
      dependencies,
      "tools/call",
      { name, arguments: args },
      "owner",
      ["read:bank_data", "write:classifications"],
    );
    assert.notEqual(allowed.isError, true);
  }
  assert.deepEqual(writes, ["upsert", "delete", "override"]);
  const invalid = await invoke(
    dependencies,
    "tools/call",
    {
      name: "upsert_classification_rule",
      arguments: { ...INITIAL_OWNER_RULES[0], priority: Infinity },
    },
    "owner",
    ["read:bank_data", "write:classifications"],
  );
  assert.equal(invalid.isError, true);
  assert.deepEqual(writes, ["upsert", "delete", "override"]);
  assert.deepEqual(
    content(await call(dependencies, "list_classification_rules", {})),
    { rules: [], overrides: [] },
  );
});

test("MCP excludes persisted legacy observations from bounded transaction results and current connection status", async (t) => {
  const previousKey = process.env.BANK_CONNECTION_ENCRYPTION_KEY;
  process.env.BANK_CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 37).toString("base64");
  t.after(() => {
    if (previousKey === undefined) delete process.env.BANK_CONNECTION_ENCRYPTION_KEY;
    else process.env.BANK_CONNECTION_ENCRYPTION_KEY = previousKey;
  });
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({
    accounts: ["account-one", "account-two", "account-three", "account-four"],
  });
  const getObservations = dependencies.getAccountFetchObservations;
  dependencies.getAccountFetchObservations = async (connection) =>
    (await getObservations(connection)).map((row) => ({
      ...row,
      broad_success: row.last_success,
    }));
  await call(dependencies, "get_account_summary", range);
  const connection = await dependencies.getBankConnection("owner");
  assert.ok(connection);
  const legacy = await dependencies.getAccountFetchObservations(connection);
  assert.equal(legacy.length, 8);
  dependencies.getAccountDetails = async (accountId) => ({
    identification_hash: `stable-${accountId}`,
    currency: "EUR",
    cash_account_type: "CARD",
  });
  await dependencies.upsertFinancialRule("owner", {
    id: "fixture-business",
    priority: 100,
    merchant_text: "Coffee kiosk",
    direction: "debit",
    except_amount: null,
    purpose: "business",
    project: "INCREMNT",
    flow_kind: "expense",
  });
  const result = await call(dependencies, "find_transactions", {
    ...range,
    purpose: "business",
    project: "INCREMNT",
    flow_kind: "expense",
    limit: 1,
  });
  const output = content(result);
  assert.equal(output.error, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16_000);
  assert.equal(output.matched_count, 236);
  assert.deepEqual(output.totals, [
    { currency: "EUR", count: 236, debit: "23.60", credit: "0", net: "-23.60" },
  ]);
  assert.equal(z.array(z.unknown()).parse(output.transactions).length, 1);
  assert.equal(z.object({ matched_count: z.number() }).parse(output.pending).matched_count, 4);
  const observations = z.array(z.object({ account_ref: z.string(), resource: z.string() }));
  const current = observations.parse(output.data_status);
  assert.equal(current.length, 4);
  assert.ok(current.every((row) => row.resource === "transactions"));
  assert.ok(current.every((row) => !legacy.some((old) => old.account_ref === row.account_ref)));
  const persisted = await dependencies.getAccountFetchObservations(connection);
  assert.equal(persisted.length, 12);
  assert.deepEqual(persisted.slice(0, legacy.length), legacy);
  const status = content(await call(dependencies, "get_connection_status", {}));
  assert.deepEqual(status.data_status, output.data_status);
  const selected = content(await call(dependencies, "find_transactions", {
    ...range,
    account_refs: [current[0].account_ref],
    limit: 1,
  }));
  assert.deepEqual(
    observations.parse(selected.data_status).map((row) => [row.account_ref, row.resource]),
    [[current[0].account_ref, "transactions"]],
  );
  const summary = content(await call(dependencies, "get_account_summary", range));
  assert.equal(observations.parse(summary.data_status).length, 8);
  const withBalances = content(await call(dependencies, "get_connection_status", {}));
  assert.deepEqual(withBalances.data_status, summary.data_status);
  dependencies.getSession = async () => ({
    accounts: ["account-one", "account-two", "account-three", "account-four"],
    access: { valid_until: "2020-01-01T00:00:00Z" },
  });
  const expired = await call(dependencies, "get_transaction_totals", range);
  assert.equal(expired.isError, true);
  assert.deepEqual(content(expired).data_status, withBalances.data_status);
});

test("strong references and overrides survive reconnects, with complete compact MCP results bounded", async () => {
  const previousKey = process.env.BANK_CONNECTION_ENCRYPTION_KEY;
  process.env.BANK_CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 31).toString(
    "base64",
  );
  try {
    const { dependencies } = syntheticBank();
    let generation = 1;
    dependencies.getBankConnection = async (subject) => ({
      subject,
      sessionId: `session-${generation}`,
      connectionId: `generation-${generation}`,
      connectedAt: "2026-01-01",
      consentExpiresAt: null,
      country: "IE",
      provider: "Fixture",
    });
    dependencies.getSession = async () => ({
      accounts: [`rotating-account-${generation}`],
    });
    dependencies.getAccountDetails = async () => ({
      identification_hash: "persistent-bank-account",
      currency: "EUR",
      cash_account_type: "CARD",
    });
    let overrideRef: string | null = null;
    dependencies.listTransactionOverrides = async () =>
      overrideRef
        ? [
            {
              transaction_ref: overrideRef,
              purpose: "business",
              project: "One off",
              flow_kind: "expense",
            },
          ]
        : [];
    const first = await call(dependencies, "find_transactions", {
      ...range,
      limit: 1,
    });
    const firstRows = z
      .array(
        z.object({
          transaction_ref: z.string(),
          account_ref: z.string(),
          override_supported: z.boolean(),
          override_reason: z.string().nullable(),
        }),
      )
      .parse(content(first).transactions);
    assert.equal(firstRows[0].override_supported, true);
    assert.equal(firstRows[0].override_reason, null);
    overrideRef = firstRows[0].transaction_ref;
    const oldCursor = content(first).next_cursor;
    generation++;
    const after = await call(dependencies, "find_transactions", {
      ...range,
      detail: "full",
      limit: 50,
    });
    assert(Buffer.byteLength(JSON.stringify(after)) <= 16_000);
    const assigned = await call(dependencies, "find_transactions", {
      ...range,
      detail: "full",
      purpose: "business",
      project: "One off",
    });
    const rows = z
      .array(
        z.object({
          transaction_ref: z.string(),
          account_ref: z.string(),
          purpose: z.string(),
          project: z.string().nullable(),
          classification_source: z.string(),
        }),
      )
      .parse(content(assigned).transactions);
    assert.equal(rows[0].transaction_ref, firstRows[0].transaction_ref);
    assert.equal(rows[0].account_ref, firstRows[0].account_ref);
    assert.equal(rows[0].purpose, "business");
    assert.equal(rows[0].project, "One off");
    assert.equal(rows[0].classification_source, "transaction_override");
    const expired = await call(dependencies, "find_transactions", {
      cursor: oldCursor,
    });
    assert.equal(expired.isError, true);
    const totals = content(
      await call(dependencies, "get_transaction_totals", {
        ...range,
        purpose: "business",
        project: "One off",
      }),
    );
    assert.equal(totals.matched_count, 1);
    assert.deepEqual(totals.totals, [
      { currency: "EUR", count: 1, debit: "0.10", credit: "0", net: "-0.10" },
    ]);
    const pending = z
      .object({ matched_count: z.number() })
      .parse(content(after).pending);
    assert.equal(pending.matched_count, 1);
  } finally {
    if (previousKey === undefined)
      delete process.env.BANK_CONNECTION_ENCRYPTION_KEY;
    else process.env.BANK_CONNECTION_ENCRYPTION_KEY = previousKey;
  }
});

test("MCP refuses duplicate and contradictory strong transaction identities without applying old overrides", async () => {
  const previousKey = process.env.BANK_CONNECTION_ENCRYPTION_KEY;
  process.env.BANK_CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 23).toString(
    "base64",
  );
  try {
    const { dependencies } = syntheticBank();
    dependencies.getSession = async () => ({ accounts: ["account"] });
    dependencies.getAccountDetails = async () => ({
      identification_hash: "unique-hash",
      currency: "EUR",
      cash_account_type: "CARD",
    });
    const transaction = {
      booking_date: "2026-01-15",
      status: "BOOK",
      entry_reference: "entry",
      creditor: { name: "Amazon" },
      credit_debit_indicator: "DBIT",
      transaction_amount: { amount: "10", currency: "EUR" },
    } satisfies EnableBankingTransaction;
    let rows = [transaction];
    dependencies.getAllAccountTransactions = async () => rows;
    const first = z
      .array(
        z.object({
          transaction_ref: z.string(),
          override_supported: z.boolean(),
        }),
      )
      .parse(
        content(await call(dependencies, "find_transactions", range))
          .transactions,
      )[0];
    const labels = {
      transaction_ref: first.transaction_ref,
      purpose: "business",
      project: "INCREMNT",
      flow_kind: "expense",
    };
    const write = () =>
      invoke(
        dependencies,
        "tools/call",
        { name: "set_transaction_override", arguments: labels },
        "owner",
        ["read:bank_data", "write:classifications"],
      );
    assert.notEqual((await write()).isError, true);
    assert.equal(
      content(
        await call(dependencies, "get_transaction_totals", {
          ...range,
          purpose: "business",
        }),
      ).matched_count,
      1,
    );
    rows = [transaction, transaction];
    const duplicates = z
      .array(z.object({ override_supported: z.boolean(), purpose: z.string() }))
      .parse(
        content(await call(dependencies, "find_transactions", range))
          .transactions,
      );
    assert(
      duplicates.every(
        (row) => !row.override_supported && row.purpose === "unassigned",
      ),
    );
    assert.equal((await write()).isError, true);
    rows = [
      { ...transaction, transaction_amount: { amount: "99", currency: "EUR" } },
    ];
    const conflict = z
      .array(z.object({ override_supported: z.boolean(), purpose: z.string() }))
      .parse(
        content(await call(dependencies, "find_transactions", range))
          .transactions,
      )[0];
    assert.equal(conflict.override_supported, false);
    assert.equal(conflict.purpose, "unassigned");
    assert.equal((await write()).isError, true);
  } finally {
    if (previousKey === undefined)
      delete process.env.BANK_CONNECTION_ENCRYPTION_KEY;
    else process.env.BANK_CONNECTION_ENCRYPTION_KEY = previousKey;
  }
});

test("clearing a one-off restores current merchant rules and remains scoped, isolated and repeatable", async () => {
  const previousKey = process.env.BANK_CONNECTION_ENCRYPTION_KEY;
  process.env.BANK_CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 37).toString("base64");
  try {
    const { dependencies } = syntheticBank();
    dependencies.getSession = async () => ({ accounts: ["account"] });
    dependencies.getAccountDetails = async () => ({ identification_hash: "clear-test-account", currency: "EUR" });
    dependencies.getAllAccountTransactions = async () => [{
      booking_date: "2026-01-15",
      status: "BOOK",
      entry_reference: "entry",
      creditor: { name: "Amazon" },
      credit_debit_indicator: "DBIT",
      transaction_amount: { amount: "10.00", currency: "EUR" },
    }];
    const rule = {
      id: "amazon", merchant_key: "amazon", priority: 100, direction: "debit",
      except_amount: null, purpose: "personal", project: null, flow_kind: "expense",
    };
    await dependencies.upsertFinancialRule("owner", rule);
    const read = async () => z.array(z.object({
      transaction_ref: z.string(), purpose: z.string(), project: z.string().nullable(), classification_source: z.string(),
    })).parse(content(await call(dependencies, "find_transactions", { ...range, detail: "full" })).transactions)[0];
    const transaction_ref = (await read()).transaction_ref;
    const labels = { transaction_ref, purpose: "business", project: "One off", flow_kind: "expense" };
    const write = (args: Record<string, unknown>, subject = "owner", scopes = ["read:bank_data", "write:classifications"]) =>
      invoke(dependencies, "tools/call", { name: "set_transaction_override", arguments: args }, subject, scopes);
    assert.notEqual((await write(labels)).isError, true);
    await dependencies.upsertFinancialRule("owner", { ...rule, project: "Updated rule" });
    const clear = { transaction_ref, labels: null };
    for (const scopes of [["read:bank_data"], ["write:classifications"], []]) {
      const denied = await write(clear, "owner", scopes);
      assert.equal(denied.isError, true);
      assert.equal(z.object({ code: z.string() }).parse(content(denied).error).code, "insufficient_scope");
    }
    assert.equal((await read()).project, "One off");
    for (const invalid of [{ ...clear, purpose: "personal" }, { ...clear, labels: {} }, { transaction_ref }])
      assert.equal((await write(invalid)).isError, true);
    assert.equal((await read()).project, "One off");
    assert.deepEqual(content(await write(clear, "another-owner")), { override: null });
    assert.equal((await read()).project, "One off");
    for (let attempt = 0; attempt < 2; attempt++) {
      const cleared = await write(clear);
      assert.notEqual(cleared.isError, true);
      assert.deepEqual(content(cleared), { override: null });
      const restored = await read();
      assert.equal(restored.purpose, "personal");
      assert.equal(restored.project, "Updated rule");
      assert.equal(restored.classification_source, "user_rule");
    }
    assert.equal(content(await call(dependencies, "get_transaction_totals", { ...range, purpose: "business" })).matched_count, 0);
    assert.equal(content(await call(dependencies, "get_transaction_totals", { ...range, purpose: "personal" })).matched_count, 1);
    await dependencies.deleteFinancialRule("owner", rule.id);
    assert.equal((await read()).purpose, "unassigned");
    assert.equal((await read()).classification_source, "family");
  } finally {
    if (previousKey === undefined) delete process.env.BANK_CONNECTION_ENCRYPTION_KEY;
    else process.env.BANK_CONNECTION_ENCRYPTION_KEY = previousKey;
  }
});

test("connection status names each account's ref stability", async () => {
  const previousKey = process.env.BANK_CONNECTION_ENCRYPTION_KEY;
  process.env.BANK_CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 31).toString("base64");
  try {
    const { dependencies } = syntheticBank();
    dependencies.getSession = async () => ({
      accounts: ["stable-account", "missing-details", "no-hash"],
    });
    dependencies.getAccountDetails = async (accountId) => {
      if (accountId === "missing-details") throw new Error("details failed");
      return accountId === "stable-account"
        ? { identification_hash: "hash", currency: "EUR", cash_account_type: "CACC" }
        : { currency: "EUR" };
    };
    const status = z
      .object({
        accounts: z.array(
          z.object({ account_ref: z.string(), account_ref_stability: z.string() }),
        ),
      })
      .parse(content(await call(dependencies, "get_connection_status", {})));
    assert.deepEqual(
      status.accounts.map((account) => account.account_ref_stability),
      ["stable", "details_unavailable", "no_identification_hash"],
    );
    const summary = z
      .object({
        accounts: z.array(z.object({ account_ref_stability: z.string() })),
      })
      .parse(
        content(
          await call(dependencies, "get_account_summary", {
            date_from: "2026-01-01",
            date_to: "2026-01-31",
          }),
        ),
      );
    assert.deepEqual(
      summary.accounts.map((account) => account.account_ref_stability),
      ["stable", "details_unavailable", "no_identification_hash"],
    );
  } finally {
    if (previousKey === undefined) delete process.env.BANK_CONNECTION_ENCRYPTION_KEY;
    else process.env.BANK_CONNECTION_ENCRYPTION_KEY = previousKey;
  }
});

test("MCP carries the renewal warning through provider failure, and exposes provider expiry without fetching details", async () => {
  const { EnableBankingError } = await import("../enable-banking/client");
  const { dependencies } = syntheticBank();
  const baseConnection = (await dependencies.getBankConnection("owner"))!;
  const expiry = new Date(Date.now() + 6 * 86400000).toISOString();
  dependencies.getBankConnection = async () => ({
    ...baseConnection,
    consentExpiresAt: expiry,
  });
  const consent = z.object({ state: z.string(), warning: z.string().nullable() });
  dependencies.getSession = async () => {
    throw new EnableBankingError("Synthetic outage", 503);
  };
  const failed = await call(dependencies, "find_transactions", range);
  assert.equal(failed.isError, true);
  assert.deepEqual(consent.parse(content(failed).consent), {
    state: "expiring",
    warning: "Bank consent expires within seven days. Reconnect soon.",
  });
  dependencies.getSession = async () => ({
    accounts: ["synthetic-account"],
    access: { valid_until: expiry },
    status: "EXPIRED",
  });
  dependencies.getAccountDetails = async () => assert.fail("Expired accounts need no live details");
  const expired = await call(dependencies, "find_transactions", range);
  assert.equal(expired.isError, true);
  assert.deepEqual(consent.parse(content(expired).consent), {
    state: "expired",
    warning: null,
  });
});

for (const source of ["details", "private mapping"] as const)
test(`reconnect uses the provider session hash and reads legacy rules and overrides via ${source}`, async (t) => {
  const previousKey = process.env.BANK_CONNECTION_ENCRYPTION_KEY;
  process.env.BANK_CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 33).toString("base64");
  t.after(() => {
    if (previousKey === undefined) delete process.env.BANK_CONNECTION_ENCRYPTION_KEY;
    else process.env.BANK_CONNECTION_ENCRYPTION_KEY = previousKey;
  });
  const { stableRef } = await import("../transactions-identity");
  const { dependencies } = syntheticBank();
  const readRows = dependencies.getAllAccountTransactions;
  dependencies.getAllAccountTransactions = async (...args) => (await readRows(...args)).slice(0, 3);
  const baseConnection = (await dependencies.getBankConnection("owner"))!;
  const hash = "synthetic-primary";
  const details = { identification_hash: hash, currency: "EUR", cash_account_type: "CARD" };
  let generation = 1;
  dependencies.getBankConnection = async () => ({
    ...baseConnection,
    connectionId: `generation-${generation}`,
    sessionId: `session-${generation}`,
  });
  dependencies.getSession = async () => ({
    accounts: [`uid-${generation}`],
    accounts_data: [{ uid: `uid-${generation}`, identification_hash: hash }],
  });
  dependencies.getAccountDetails = async () => details;
  const getRef = async () => {
    const status = content(await call(dependencies, "get_connection_status", {}));
    const [account] = z.array(z.object({
      account_ref: z.string(),
      account_ref_stability: z.literal("stable"),
    })).parse(status.accounts);
    return account.account_ref;
  };
  const initialRef = await getRef();
  const legacyIdentity = JSON.stringify(["Synthetic", "IE", hash, "EUR", "CARD"]);
  let legacyRef = stableRef("owner", "acc", legacyIdentity);
  if (source === "private mapping") {
    const { accountRef } = await import("./transaction-query");
    legacyRef = accountRef({ subject: "owner", sessionId: "old-session" }, "old-uid");
    const previous = process.env.BANK_ACCOUNT_REF_ALIASES;
    t.after(() => {
      if (previous === undefined) delete process.env.BANK_ACCOUNT_REF_ALIASES;
      else process.env.BANK_ACCOUNT_REF_ALIASES = previous;
    });
    process.env.BANK_ACCOUNT_REF_ALIASES = JSON.stringify([[legacyRef, initialRef]]);
  }
  const oldTransactionRef = stableRef("owner", "txn", JSON.stringify([legacyIdentity, ["entry", "private-entry-0"]]));
  await call(dependencies, "find_transactions", range);
  await dependencies.setTransactionOverride("owner", {
    transaction_ref: oldTransactionRef,
    purpose: "personal",
    project: null,
    flow_kind: null,
  });
  await dependencies.upsertFinancialRule("owner", {
    id: "synthetic-scoped-rule",
    priority: 1,
    merchant_text: "Coffee kiosk",
    account_ref: legacyRef,
    direction: "debit",
    except_amount: null,
    purpose: "business",
    project: null,
    flow_kind: null,
  });
  generation = 2;
  dependencies.getAccountDetails = async () => { throw new Error("Synthetic outage"); };
  assert.equal(await getRef(), initialRef, "Use the bank's session hash through a details outage");
  dependencies.getAccountDetails = async () => ({ ...details, currency: "GBP" });
  assert.equal(await getRef(), initialRef, "Account metadata can change without changing its identity");
  dependencies.getAccountDetails = async () => details;
  const result = await call(dependencies, "find_transactions", {
    ...range,
    account_refs: [legacyRef],
    limit: 50,
  });
  assert.equal(result.isError, undefined);
  const rows = z.array(z.object({
    account_ref: z.string(),
    transaction_ref: z.string(),
    purpose_source: z.string(),
  })).parse(content(result).transactions);
  assert.ok(rows.every((row) => row.account_ref === initialRef));
  assert.equal(rows.find((row) => row.transaction_ref === oldTransactionRef)?.purpose_source, "transaction_override");
  assert.ok(rows.some((row) => row.purpose_source === "user_rule"));
});

test("breakdown pages fit the complete tool budget and offsets traverse groups without omissions", async () => {
  const { dependencies } = syntheticBank();
  dependencies.getAllAccountTransactions = async () => Array.from({ length: 60 }, (_, i) => ({
    booking_date: "2026-01-03", creditor: { name: "Synthetic retailer " + i },
    credit_debit_indicator: "DBIT", status: "BOOK",
    transaction_amount: { amount: "12.34", currency: "EUR" },
  }));
  const merchants = new Set<string>();
  let offset: number | null = 0;
  let pages = 0;
  while (offset !== null) {
    const result = await call(dependencies, "get_transaction_breakdown", {
      ...range, group_by: ["merchant_key"], offset,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16000);
    assert.doesNotMatch(JSON.stringify(result), /private-account|private-iban|server-session/);
    const page = z.object({
      matched_groups: z.literal(60), next_offset: z.number().nullable(),
      groups: z.array(z.object({ key: z.object({ merchant_key: z.string() }) })),
    }).parse(content(result));
    for (const { key } of page.groups) {
      assert.ok(!merchants.has(key.merchant_key));
      merchants.add(key.merchant_key);
    }
    assert.ok(page.next_offset === null || page.next_offset === offset + page.groups.length);
    offset = page.next_offset;
    assert.ok(++pages <= 60);
  }
  assert.equal(merchants.size, 60);
  assert.ok(pages > 2);
});

test("unknown tools and invalid reports cannot trigger transaction reads", async () => {
  const { dependencies, calls } = syntheticBank();
  let sessions = 0;
  const getSession = dependencies.getSession;
  dependencies.getSession = async (id) => { sessions++; return getSession(id); };
  const unknown = await call(dependencies, "unsupported_tool", {});
  assert.equal(unknown.isError, true);
  assert.equal(sessions, 0);
  for (const [name, filters] of [
    ["get_transaction_breakdown", { group_by: ["purpose", "purpose"] }],
    ["get_transaction_breakdown", { group_by: ["purpose"], previous_to: "2026-01-05" }],
    ["get_transaction_breakdown", { group_by: ["merchant_key"], order_by: "expense_increase" }],
    ["get_transaction_breakdown", { group_by: ["private_field"] }],
    ["get_recurring_transactions", { next_from: "2026-02-29" }],
    ["get_recurring_transactions", { next_from: "2026-02-01", next_to: "2026-01-01" }],
    ["get_recurring_transactions", { limit: 51 }],
    ["get_recurring_transactions", { offset: -1 }],
    ["get_recurring_transactions", { min_observations: 0 }],
    ["preview_classification_rule", { delete_rule_id: "missing" }],
    ["preview_classification_rule", { rule: { id: "incomplete" } }],
    ["summarize_spending", { misspelled_filter: "private_input" }],
  ] as const) {
    const result = await call(dependencies, name, { ...range, ...filters });
    assert.equal(result.isError, true, name);
    assert.doesNotMatch(JSON.stringify(result), /private_input|private_field/);
  }
  assert.equal(calls.length, 0);
});

test("connection metadata supports a single-account read without fetching other transactions or balances", async () => {
  const { dependencies, calls } = syntheticBank();
  const balances: string[] = [];
  dependencies.getAccountBalances = async (id) => { balances.push(id); return []; };
  const status = content(await call(dependencies, "get_connection_status", {}));
  const accounts = z.array(z.object({
    account_ref: z.string(), account_type: z.literal("CARD"), currency: z.literal("EUR"),
  })).parse(status.accounts);
  assert.equal(calls.length, 0);
  const summary = content(await call(dependencies, "get_account_summary", {
    ...range, account_refs: [accounts[1].account_ref],
  }));
  assert.deepEqual(balances, ["private-account-two"]);
  assert.deepEqual(calls.map((item) => item.accountId), balances);
  z.array(z.object({
    account_ref: z.literal(accounts[1].account_ref), name: z.literal("Linked account 2"),
    status_counts: z.object({ BOOK: z.literal(59), PDNG: z.literal(1), UNKNOWN: z.literal(0) }),
    transaction_currencies: z.tuple([z.literal("EUR")]),
  })).length(1).parse(summary.accounts);
});

test("comparisons reuse identical reads and guard against cross-currency subtraction", async () => {
  const { dependencies, calls } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account"] });
  const window = {
    current_from: range.date_from, current_to: range.date_to,
    previous_from: range.date_from, previous_to: range.date_to,
  };
  await call(dependencies, "compare_spending_periods", window);
  assert.equal(calls.length, 1);
  dependencies.getAllAccountTransactions = async () => ["EUR", "USD"].map((currency, index) => ({
    booking_date: index ? "2025-12-10" : "2026-01-10", status: "BOOK",
    creditor: { name: "Coffee kiosk" }, credit_debit_indicator: "DBIT",
    transaction_amount: { amount: "3.75", currency },
  }));
  const dates = { ...window, previous_from: "2025-12-01", previous_to: "2025-12-31" };
  const legacy = content(await call(dependencies, "compare_spending_periods", dates));
  assert.equal(typeof legacy.discretionary_monthly_change, "number");
  assert.match(String(legacy.comparison_warning), /Disregard/);
  const report = content(await call(dependencies, "compare_spending_periods", {
    ...dates, guard_monthly_change: true,
  }));
  assert.equal(report.baseline_comparison, "different_currencies");
  assert.equal(report.discretionary_monthly_change, null);
  const changes = z.array(z.object({ currency: z.string(), expense: z.string() })).parse(report.exact_changes);
  assert.deepEqual(changes, [{ currency: "EUR", expense: "3.75" }, { currency: "USD", expense: "-3.75" }]);
});

test("rule previews respect protected flows, compare replacements and deletions, and cannot save labels", async () => {
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account"] });
  dependencies.getAllAccountTransactions = async () => ["CARD_PAYMENT", "INTERNAL_TRANSFER", "CARD_REFUND", "CARD_PAYMENT"].map((code, index) => ({
    booking_date: "2026-01-07", status: index === 3 ? "PDNG" : "BOOK",
    creditor: { name: "Coffee kiosk" }, credit_debit_indicator: "DBIT",
    bank_transaction_code: { code }, transaction_amount: { amount: "2.00", currency: "EUR" },
  }));
  const rule = {
    id: "example", priority: 10, purpose: "business", project: "Side", flow_kind: "expense",
    merchant_text: "Coffee", direction: "debit", except_amount: null,
  } as const;
  const writes: string[] = [];
  dependencies.upsertFinancialRule = async () => { writes.push("save"); return rule; };
  dependencies.deleteFinancialRule = async () => { writes.push("delete"); return true; };
  const preview = async (args: Record<string, unknown>) =>
    content(await call(dependencies, "preview_classification_rule", { ...range, ...args }));
  const added = await preview({ rule, example_limit: 1 });
  assert.equal(added.operation, "create");
  assert.equal(added.evaluated, 3);
  assert.equal(added.matched_after, 3);
  assert.equal(added.changed_count, 3);
  assert.equal(added.flow_changes, 0);
  assert.equal(added.project_changes, 3);
  assert.deepEqual(added.affected_totals, [{ currency: "EUR", count: 3, debit: "6.00", credit: "0", net: "-6.00" }]);
  assert.equal(z.array(z.unknown()).parse(added.examples).length, 1);
  assert.doesNotMatch(JSON.stringify(added), /private-account|raw_descriptor|server-session/);
  dependencies.listFinancialRules = async () => [rule];
  const replaced = await preview({ rule: { ...rule, flow_kind: "transfer" } });
  assert.equal(replaced.operation, "replace");
  assert.equal(replaced.flow_changes, 1);
  assert.equal(replaced.changed_count, 1);
  const removed = await preview({ delete_rule_id: "example" });
  assert.equal(removed.operation, "delete");
  assert.equal(removed.matched_before, 3);
  assert.equal(removed.matched_after, 0);
  assert.equal(removed.project_changes, 3);
  const masked = await preview({ rule: { ...rule, id: "lower", priority: 1, project: null } });
  assert.equal(masked.matched_after, 0);
  const provenance = await preview({ rule: { ...rule, id: "winner", priority: 15 } });
  assert.equal(provenance.provenance_only, 3);
  assert.equal(provenance.changed_count, 0);
  assert.deepEqual(writes, []);
});

test("stored label selectors work while disconnected and never broaden across record types", async () => {
  const { dependencies } = syntheticBank();
  const rule = {
    id: "side-business", priority: 5, purpose: "business", project: "Side", flow_kind: "expense",
    merchant_key: "coffee", direction: "debit", except_amount: null,
  } as const;
  const override = {
    transaction_ref: "txn_" + "a".repeat(43), purpose: "personal", project: null, flow_kind: "expense",
  } as const;
  dependencies.getBankConnection = async () => { throw new Error("No bank reads"); };
  dependencies.listFinancialRules = async () => [rule];
  dependencies.listTransactionOverrides = async () => [override];
  for (const selector of [{ id: rule.id }, { merchant: "COF" }, { purpose: "business" }, { project: "Side" }, { kind: "rules" }]) {
    const result = await call(dependencies, "list_classification_rules", selector);
    assert.deepEqual(content(result), { rules: [rule], overrides: [] });
  }
  for (const selector of [{ transaction_ref: override.transaction_ref }, { kind: "overrides" }]) {
    const result = await call(dependencies, "list_classification_rules", selector);
    assert.deepEqual(content(result), { rules: [], overrides: [override] });
  }
  assert.deepEqual(content(await call(dependencies, "list_classification_rules", { flow_kind: "income" })),
    { rules: [], overrides: [] });
});

test("preview and searches use saved one-off precedence and the same pending filters as totals", async (t) => {
  const prior = process.env.BANK_CONNECTION_ENCRYPTION_KEY;
  process.env.BANK_CONNECTION_ENCRYPTION_KEY = Buffer.alloc(32, 71).toString("base64");
  t.after(() => {
    if (prior === undefined) delete process.env.BANK_CONNECTION_ENCRYPTION_KEY;
    else process.env.BANK_CONNECTION_ENCRYPTION_KEY = prior;
  });
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account"] });
  dependencies.getAccountDetails = async () => ({ identification_hash: "example" });
  dependencies.getAllAccountTransactions = async () => ["BOOK", "BOOK", "PDNG"].map((status, i) => ({
    booking_date: "2026-01-03", status, entry_reference: "private-" + i,
    creditor: { name: "Amazon Prime" }, credit_debit_indicator: "DBIT",
    transaction_amount: { amount: "12.00", currency: "EUR" },
  }));
  const rule = {
    id: "prime", priority: 1, purpose: "business", project: "Side", flow_kind: "expense",
    merchant_key: "amazon_prime", direction: "debit", except_amount: null,
  } as const;
  dependencies.listFinancialRules = async () => [rule];
  const search = async (filters: Record<string, unknown>) =>
    content(await call(dependencies, "find_transactions", { ...range, detail: "full", ...filters }));
  const [first] = z.array(z.object({ transaction_ref: z.string(), confidence: z.string() }))
    .parse((await search({})).transactions);
  await dependencies.setTransactionOverride("owner", {
    transaction_ref: first.transaction_ref, purpose: "personal", project: null, flow_kind: null,
  });
  const filters = {
    matched_rule_id: "prime", merchant_key: "amazon_prime", confidence: first.confidence,
    purpose_source: "user_rule", classification_source: "user_rule", has_project: true,
    override_supported: true, direction: "debit", week_part: "weekend", zero_amount: false,
  };
  const page = await search(filters);
  assert.equal(page.matched_count, 1);
  const totals = content(await call(dependencies, "get_transaction_totals", { ...range, ...filters }));
  assert.deepEqual(page.totals, totals.totals);
  assert.deepEqual(page.pending, totals.pending);
  assert.equal(z.object({ matched_count: z.number() }).parse(page.pending).matched_count, 1);
  const manual = await search({ purpose_source: "transaction_override", has_project: false });
  assert.equal(manual.matched_count, 1);
  assert.equal(z.object({ matched_count: z.number() }).parse(manual.pending).matched_count, 0);
  const preview = content(await call(dependencies, "preview_classification_rule", {
    ...range, rule: { ...rule, purpose: "personal", project: null },
  }));
  assert.equal(preview.overridden_matches, 1);
  assert.equal(preview.purpose_changes, 1);
  assert.equal(preview.changed_count, 1);
  assert.deepEqual((await search(filters)).totals, page.totals);
});

test("recurring stream selectors apply before paging and keep predictions separate from observations", async () => {
  const { dependencies } = syntheticBank();
  dependencies.getSession = async () => ({ accounts: ["private-account"] });
  const streams: Array<[string, string[], number]> = [
    ["Coffee kiosk", ["10.00", "12.00", "14.00"], 1],
    ["Amazon Prime", ["20.00", "19.00", "18.00"], 2],
    ["Home store", ["20.00", "22.00"], 7],
  ];
  dependencies.getAllAccountTransactions = async () => streams.flatMap(([merchant, amounts, day]) => amounts.map((amount, i) => ({
    creditor: { name: String(merchant) }, booking_date: `2025-0${i + 1}-0${day}`,
    credit_debit_indicator: "DBIT" as const, transaction_amount: { amount, currency: "EUR" },
    status: "BOOK", bank_transaction_code: { code: "CARD_PAYMENT" },
  })));
  const report = async (args: Record<string, unknown>) => {
    const result = await call(dependencies, "get_recurring_transactions", {
      date_from: "2025-01-01", date_to: "2025-03-31", ...args,
    });
    assert.notEqual(result.isError, true);
    return z.object({
      evaluated_on: z.string(), matched_count: z.number(), next_offset: z.number().nullable(),
      cadence_totals: z.array(z.object({ count: z.number(), sum_last_amounts_decimal: z.string() })),
      recurring: z.array(z.object({
        merchant: z.string(), latest_change: z.string().nullable(), next_expected_date: z.string().nullable(),
        days_until_expected: z.number().nullable(), amount_changes_truncated: z.boolean(),
      })),
    }).parse(content(result));
  };
  const due = await report({ sort: "next_due", limit: 1 });
  assert.equal(due.matched_count, 3);
  assert.equal(due.next_offset, 1);
  assert.equal(due.recurring[0].merchant, "Coffee kiosk");
  assert.equal(due.recurring[0].latest_change, "increase");
  assert.equal(due.recurring[0].days_until_expected,
    (Date.parse("2025-04-01") - Date.parse(due.evaluated_on)) / 86400000);
  assert.deepEqual(due.cadence_totals, [{ count: 2, sum_last_amounts_decimal: "32.00" }]);
  assert.equal((await report({ sort: "next_due", offset: 2 })).recurring[0].days_until_expected, null);
  const selected = await report({
    merchant: "AMAZON", min_observations: 3, latest_change: "decrease",
    cadence: "monthly", next_from: "2025-04-02", next_to: "2025-04-02", confidence: "medium",
    charge_state: "insufficient_evidence",
  });
  assert.equal(selected.matched_count, 1);
  assert.equal(selected.recurring[0].merchant, "Amazon Prime");
  assert.equal((await report({ cadence: "unknown" })).matched_count, 1);
  assert.equal((await report({ min_observations: 4 })).matched_count, 0);
  assert.equal((await report({ latest_change: "unchanged" })).matched_count, 0);
  assert.equal((await report({ sort: "recent" })).recurring[0].merchant, "Amazon Prime");
  assert.equal((await report({ sort: "largest" })).recurring[0].merchant, "Home store");
});

test("weekly reports flag truncated price history and can omit cross-account observations", async () => {
  const { dependencies } = syntheticBank();
  dependencies.getAllAccountTransactions = async (id) => {
    const second = id === "private-account-two";
    return Array.from({ length: second ? 1 : 12 }, (_, i) => ({
      booking_date: new Date(Date.UTC(2025, 0, second ? 2 : 1 + 7 * i)).toISOString().slice(0, 10),
      creditor: { name: "Coffee kiosk" }, credit_debit_indicator: "DBIT", status: "BOOK",
      transaction_amount: { amount: String(10 + i), currency: "EUR" },
      bank_transaction_code: { code: "CARD_PAYMENT" },
    }));
  };
  const args = { date_from: "2025-01-01", date_to: "2025-04-01", cadence: "weekly" };
  const report = content(await call(dependencies, "get_recurring_transactions", args));
  z.array(z.object({
    amount_changes_truncated: z.literal(true), amount_change_count: z.literal(11),
    amount_changes: z.array(z.unknown()).length(10),
  })).length(1).parse(report.recurring);
  z.array(z.unknown()).length(1).parse(report.merchant_amount_changes);
  const focused = content(await call(dependencies, "get_recurring_transactions", {
    ...args, include_merchant_changes: false,
  }));
  assert.deepEqual(focused.recurring, report.recurring);
  assert.deepEqual(focused.merchant_amount_changes, []);
});
