import { useEffect, useState } from "react";

import { bankConsentLimit, buildConnectHref, filterBanks, getPsuTypes } from "@/lib/enable-banking/directory";
import type { EnableBankingAspsp, EnableBankingPsuType } from "@/lib/enable-banking/types";

export type BankCountry = { code: string; label: string };
type Directory =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; banks: EnableBankingAspsp[] };

const PAGE_SIZE = 8;

export function BankPicker({
  countries,
  expectedOrigin,
}: {
  countries: BankCountry[];
  expectedOrigin: string | null;
}) {
  const [country, setCountry] = useState(countries[0]?.code ?? "IE");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [directory, setDirectory] = useState<Directory>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<EnableBankingAspsp | null>(null);
  const [psuType, setPsuType] = useState<EnableBankingPsuType>("personal");

  useEffect(() => {
    const controller = new AbortController();
    async function loadBanks() {
      try {
        const response = await fetch(`/api/enable-banking/aspsps?${new URLSearchParams({ country })}`, {
          cache: "no-store",
          credentials: "include",
          signal: controller.signal,
        });
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !Array.isArray(data?.aspsps)) {
          setDirectory({
            status: "error",
            message: typeof data?.error === "string" ? data.error : "Unable to load supported banks.",
          });
          return;
        }
        setDirectory({ status: "ready", banks: data.aspsps });
      } catch {
        if (!controller.signal.aborted) {
          setDirectory({ status: "error", message: "Unable to load supported banks. Check your connection." });
        }
      }
    }
    void loadBanks();
    return () => controller.abort();
  }, [country, attempt]);

  function search(value: string) {
    setQuery(value);
    setLimit(PAGE_SIZE);
    setSelected(null);
  }

  const matches = directory.status === "ready" ? filterBanks(directory.banks, query) : [];
  const visible = matches.slice(0, limit);
  const types = selected ? getPsuTypes(selected) : [];
  const resultCount = matches.length > limit
    ? `Showing ${visible.length} of ${matches.length} banks.`
    : `${matches.length} bank${matches.length === 1 ? "" : "s"} found.`;

  return (
    <section className="bank-picker" aria-label="Bank connection picker">
      <div className="bank-picker-controls">
        <label className="bank-field">
          <span>Country</span>
          <select
            className="bank-select"
            onChange={(event) => {
              setCountry(event.target.value);
              search("");
              setDirectory({ status: "loading" });
            }}
            value={country}
          >
            {countries.map((option) => (
              <option key={option.code} value={option.code}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="bank-field bank-field-search">
          <span>Bank</span>
          <input
            className="bank-search"
            onChange={(event) => search(event.target.value)}
            placeholder="Search by bank name"
            type="search"
            value={query}
          />
        </label>
      </div>

      <p className="bank-picker-note" role="status">
        {directory.status === "loading" && "Loading supported banks."}
        {directory.status === "error" && directory.message}
        {directory.status === "ready" && (matches.length ? resultCount :
          query.trim() ? "No matching banks. Try another name." : "No supported banks for this country.")}
      </p>
      {directory.status === "error" && (
        <button className="button button-secondary" type="button" onClick={() => {
          setDirectory({ status: "loading" });
          setAttempt((previous) => previous + 1);
        }}>
          Retry bank search
        </button>
      )}

      <div className="bank-result-list" aria-busy={directory.status === "loading"}>
        {visible.map((bank) => {
          const consent = bankConsentLimit(bank.maximum_consent_validity);
          return (
            <button
              key={JSON.stringify([bank.country, bank.name, bank.bic])}
              className="bank-result"
              aria-pressed={selected === bank}
              onClick={() => {
                if (bank !== selected) {
                  setSelected(bank);
                  setPsuType(getPsuTypes(bank)[0]);
                }
              }}
              type="button"
            >
              <span className="bank-result-logo" aria-hidden="true">{bank.name.slice(0, 1).toUpperCase()}</span>
              <span className="bank-result-copy">
                <span className="bank-result-name">{bank.name}</span>
                <span className="bank-result-meta">
                  {bank.country}
                  {consent && ` · bank consent limit ${consent}`}
                  {bank.beta && " · beta"}
                </span>
              </span>
            </button>
          );
        })}
        {matches.length > limit && (
          <button type="button" className="button button-secondary" onClick={() => setLimit(limit + PAGE_SIZE)}>
            Show more banks
          </button>
        )}
      </div>

      {types.length > 1 && (
        <div className="bank-psu-strip" role="group" aria-label="Account type">
          {types.map((option) => (
            <button
              key={option}
              className="target-mode-button"
              aria-pressed={option === psuType}
              onClick={() => setPsuType(option)}
              type="button"
            >
              {option === "personal" ? "Personal" : "Business"}
            </button>
          ))}
        </div>
      )}
      {types.length === 1 && <p className="bank-picker-note">Account type · {psuType}</p>}
      {selected ? (
        <a className="button button-primary bank-connect-button" href={buildConnectHref(expectedOrigin, selected, psuType)}>
          Connect {selected.name}
        </a>
      ) : (
        <button className="button button-primary bank-connect-button" disabled type="button">
          Select a bank
        </button>
      )}
    </section>
  );
}
