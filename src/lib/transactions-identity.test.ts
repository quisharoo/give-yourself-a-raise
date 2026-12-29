import assert from "node:assert/strict";
import test from "node:test";

import { resolveAccountIdentities, resolveSessionAccounts } from "./transactions-identity.ts";

const details = (hash: string, currency = "EUR") => ({
  raw: { identification_hash: hash, currency, cash_account_type: "CACC" },
});

test("each account says why its ref will or won't survive a reconnect", () => {
  const resolved = resolveAccountIdentities("Revolut", "IE", [
    details("main"),
    "unavailable",
    { raw: { currency: "not-a-currency" } },
    { raw: { currency: "EUR" } },
    details("shared"),
    details("shared"),
    details("shared", "GBP"),
  ]);
  assert.deepEqual(
    resolved.map((account) => account.refStability),
    [
      "stable",
      "details_unavailable",
      "details_invalid",
      "no_identification_hash",
      "duplicate_identity",
      "duplicate_identity",
      "stable",
    ],
  );
  assert.ok(resolved[0].stableIdentity);
  assert.ok(resolved[6].stableIdentity);
  for (const account of resolved.slice(1, 6))
    assert.equal(account.stableIdentity, undefined);
  assert.equal(resolved[4].details?.currency, "EUR");
});

test("the same bank details give the same identity in a new session", () => {
  const [first] = resolveAccountIdentities("Revolut", "IE", [details("main")]);
  const [second] = resolveAccountIdentities("Revolut", "IE", [details("main")]);
  assert.equal(first.stableIdentity, second.stableIdentity);
});

test("session hashes match account UIDs even when provider metadata arrives out of order", () => {
  const accounts = resolveSessionAccounts({
    accounts: ["a", { uid: "b", name: "Second" }],
    accounts_data: [
      { uid: "b", identification_hash: "second" },
      { uid: "a", identification_hash: "first" },
    ],
  }, "Example", "IE", ["unavailable", "unavailable"]);
  const expected = resolveAccountIdentities("Example", "IE", [details("first"), details("second")]);
  assert.deepEqual(accounts.map((a) => a.stableIdentity), expected.map((a) => a.stableIdentity));
  assert.equal(accounts[1].name, "Second");
});

test("ambiguous session metadata needs independent account details", () => {
  const session = {
    accounts: ["a"],
    accounts_data: [
      { uid: "a", identification_hash: "first" },
      { uid: "a", identification_hash: "second" },
    ],
  };
  const [unresolved] = resolveSessionAccounts(session, "Example", "IE", ["unavailable"]);
  assert.equal(unresolved.refStability, "details_unavailable");
  assert.equal(unresolved.stableIdentity, undefined);
  const [resolved] = resolveSessionAccounts(session, "Example", "IE", [details("verified")]);
  assert.equal(resolved.stableIdentity,
    resolveAccountIdentities("Example", "IE", [details("verified")])[0].stableIdentity);
});

test("disagreement between session and detail hashes cannot confer a legacy alias", () => {
  const [account] = resolveAccountIdentities("Example", "IE", [details("old")], ["new"]);
  const [expected] = resolveAccountIdentities("Example", "IE", [details("new")]);
  assert.equal(account.stableIdentity, expected.stableIdentity);
  assert.equal(account.legacyStableIdentity, undefined);
});

test("a missing detail in a shared-hash group disables legacy disambiguation for the group", () => {
  const accounts = resolveAccountIdentities("Example", "IE",
    [details("same"), "unavailable"], ["same", "same"]);
  for (const account of accounts) {
    assert.equal(account.refStability, "duplicate_identity");
    assert.equal(account.stableIdentity, undefined);
  }
});
