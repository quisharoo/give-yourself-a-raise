import assert from "node:assert/strict";
import test from "node:test";

import { bankConsentLimit, buildConnectHref, filterBanks, getPsuTypes } from "./directory";

const bank = { name: "Crédito & A+B", country: "ES" };

test("bank search handles accents and literal punctuation without changing consent names", () => {
  const banks = [bank, { name: "Other", country: "ES" }];
  assert.deepEqual(filterBanks(banks, " CREDITO "), [bank]);
  assert.deepEqual(filterBanks(banks, "a+b"), [bank]);
  assert.deepEqual(filterBanks(banks, "   "), banks);
  assert.deepEqual(filterBanks(banks, ".*"), []);
});

test("consent links preserve accented names and selected business type on the configured origin", () => {
  const path = buildConnectHref(null, bank, "business");
  assert.ok(path.startsWith("/api/enable-banking/connect?"));
  const url = new URL(buildConnectHref("https://app.example", bank, "business"));
  assert.equal(url.href, "https://app.example" + path);
  assert.deepEqual(Object.fromEntries(url.searchParams), { ...bank, psuType: "business" });
});

test("provider account types preserve preference order without duplicate or unknown choices", () => {
  assert.deepEqual(getPsuTypes(bank), ["personal"]);
  assert.deepEqual(getPsuTypes({ ...bank, psu_types: ["business", "other", "business", "personal"] }),
    ["business", "personal"]);
});

test("consent limits use provider seconds, not days", () => {
  assert.equal(bankConsentLimit(15552000), "180 days");
  assert.equal(bankConsentLimit(86400), "1 day");
  assert.equal(bankConsentLimit(3600), "under a day");
  assert.equal(bankConsentLimit(), null);
});
