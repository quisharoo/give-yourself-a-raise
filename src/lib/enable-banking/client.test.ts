import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test, { type TestContext } from "node:test";

import { getAllAccountTransactions } from "./client.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

test("provider paging preserves filters, follows empty pages, and returns all 738 rows", async (context) => {
  syntheticCredentials(context);
  const keys: Array<string | null> = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/accounts/synthetic-account/transactions");
      assert.equal(url.searchParams.get("date_from"), "2026-01-01");
      assert.equal(url.searchParams.get("date_to"), "2026-02-01");
      assert.equal(url.searchParams.get("transaction_status"), "PDNG");
      const key = url.searchParams.get("continuation_key");
      keys.push(key);
      const count = key === null ? 300 : key === "empty" ? 0 : 438;
      return Response.json({
        transactions: Array.from({ length: count }, (_, i) => ({
          entry_reference: `${key}-${i}`,
        })),
        continuation_key:
          key === null ? "empty" : key === "empty" ? "final" : null,
      });
    },
  );
  const transactions = await getAllAccountTransactions("synthetic-account", {
    dateFrom: "2026-01-01",
    dateTo: "2026-02-01",
    transactionStatus: "PDNG",
  });
  assert.equal(transactions.length, 738);
  assert.deepEqual(keys, [null, "empty", "final"]);
});

test("provider paging rejects a repeated continuation key instead of looping", async (context) => {
  syntheticCredentials(context);
  let requests = 0;
  context.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({
      transactions: [],
      continuation_key: "private-provider-key",
    });
  });
  await assert.rejects(
    getAllAccountTransactions("synthetic-account"),
    /paging did not advance/,
  );
  assert.equal(requests, 2);
});

function syntheticCredentials(context: TestContext) {
  const originalId = process.env.ENABLE_BANKING_APPLICATION_ID;
  const originalPem = process.env.ENABLE_BANKING_PRIVATE_KEY_PEM;
  process.env.ENABLE_BANKING_APPLICATION_ID = "synthetic-app";
  process.env.ENABLE_BANKING_PRIVATE_KEY_PEM = pem;
  context.after(() => {
    if (originalId === undefined)
      delete process.env.ENABLE_BANKING_APPLICATION_ID;
    else process.env.ENABLE_BANKING_APPLICATION_ID = originalId;
    if (originalPem === undefined)
      delete process.env.ENABLE_BANKING_PRIVATE_KEY_PEM;
    else process.env.ENABLE_BANKING_PRIVATE_KEY_PEM = originalPem;
  });
}

test("provider expiry parser accepts actual access expiry and treats missing or invalid expiry as unknown", async () => {
  const { sessionConsentExpiry } = await import("./client");
  for (const valid_until of [undefined, "not a date", "2026-02-30T00:00:00Z", "2026-11-13", 123])
    assert.equal(sessionConsentExpiry({ accounts: [], access: { valid_until } }), null);
  assert.equal(sessionConsentExpiry({ accounts: [], access: { valid_until: "2026-12-01T15:30:00+02:00" } }), "2026-12-01T13:30:00.000Z");
});
test("provider structured errors preserve EXPIRED_SESSION separately from unrelated HTTP 401", async (context) => {
  syntheticCredentials(context);
  const { getSession, EnableBankingError } = await import("./client");
  for (const code of ["EXPIRED_SESSION", "INVALID_SIGNATURE"]) {
    context.mock.method(globalThis, "fetch", async () => Response.json({ error: code, message: "private provider details" }, { status: 401 }));
    await assert.rejects(getSession("private-session"), (error: unknown) => error instanceof EnableBankingError && error.code === code && error.status === 401);
  }
});
test("a failed later provider page throws rather than returning earlier rows as a complete result", async (context) => {
  syntheticCredentials(context);
  let count = 0;
  context.mock.method(globalThis, "fetch", async () => ++count === 1 ? Response.json({ transactions: [{ entry_reference: "private" }], continuation_key: "next" }) : Response.json({ error: "ASPSP_ERROR" }, { status: 502 }));
  await assert.rejects(getAllAccountTransactions("private-account")); assert.equal(count, 2);
});

test("malformed provider pages cannot masquerade as complete history", async (context) => {
  syntheticCredentials(context);
  const responses = [
    null, { transactions: "not rows" }, { transactions: [], continuation_key: 0 },
  ];
  context.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()));
  while (responses.length) {
    await assert.rejects(getAllAccountTransactions("example"), {
      name: "EnableBankingError", status: 502,
    });
  }
});

test("a single large page does not depend on the engine argument limit", async (context) => {
  syntheticCredentials(context);
  const transactions = Array(150_000).fill({});
  context.mock.method(globalThis, "fetch", async () => Response.json({ transactions }));
  assert.equal((await getAllAccountTransactions("example")).length, transactions.length);
});

test("paging preserves opaque continuation keys, strategy and PSU headers", async (context) => {
  syntheticCredentials(context);
  const key = "a+b=/ %?&";
  let calls = 0;
  context.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const params = new URL(input).searchParams;
    assert.equal(params.get("strategy"), "longest");
    assert.equal(params.get("continuation_key"), calls++ === 0 ? null : key);
    assert.equal(new Headers(init.headers).get("Psu-Accept-Language"), "en");
    assert.equal(init.cache, "no-store");
    return Response.json({ transactions: [], continuation_key: calls === 1 ? key : null });
  });
  await getAllAccountTransactions("example", { strategy: "longest" }, { "Psu-Accept-Language": "en" });
  assert.equal(calls, 2);
});

test("PSU headers forward the first client address and exclude app credentials", async () => {
  const { extractPsuHeaders } = await import("./client");
  assert.deepEqual(extractPsuHeaders(new Headers({
    "x-forwarded-for": "192.0.2.1, 192.0.2.2",
    "x-real-ip": "192.0.2.3",
    "user-agent": "example",
    authorization: "private",
    cookie: "private",
  })), { "Psu-Ip-Address": "192.0.2.1", "Psu-User-Agent": "example" });
});

test("overview associates mixed account references with the right balances and rows", async (context) => {
  syntheticCredentials(context);
  const { getSessionOverview } = await import("./client");
  context.mock.method(globalThis, "fetch", async (input: string) => {
    const [, resource, id, type] = new URL(input).pathname.split("/");
    if (resource === "sessions") {
      return Response.json({ accounts: ["first", { uid: "second", name: "Savings" }] });
    }
    return Response.json({ [type]: [{ name: id }] });
  });
  const { accounts } = await getSessionOverview("example");
  assert.deepEqual(accounts.map(({ accountId, name }) => [accountId, name]), [
    ["first", undefined], ["second", "Savings"],
  ]);
  for (const account of accounts) {
    assert.deepEqual(account.balances, [{ name: account.accountId }]);
    assert.deepEqual(account.transactions, [{ name: account.accountId }]);
  }
});

test("consent request forwards the selected bank, account type and callback unchanged", async (context) => {
  syntheticCredentials(context);
  const { startAuthorization } = await import("./client");
  const aspsp = { country: "ES", name: "A & B" };
  const redirectUrl = "https://app.example/callback";
  const validUntil = "2026-05-01T12:00:00Z";
  context.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(new URL(input).pathname, "/auth");
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
    assert.deepEqual(JSON.parse(String(init.body)), {
      access: { valid_until: validUntil }, aspsp, psu_type: "business",
      redirect_url: redirectUrl, state: "example",
    });
    return Response.json({ url: "https://bank.example" });
  });
  const result = await startAuthorization({ aspsp, psuType: "business", redirectUrl, state: "example", validUntil });
  assert.equal(result.url, "https://bank.example");
});
