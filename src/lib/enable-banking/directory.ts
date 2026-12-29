import type { EnableBankingAspsp, EnableBankingPsuType } from "./types";

function searchKey(value: string) {
  return value.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

export function filterBanks(banks: EnableBankingAspsp[], query = "") {
  const key = searchKey(query);
  return key ? banks.filter((bank) => searchKey(bank.name).includes(key)) : banks;
}

export function getPsuTypes(bank: EnableBankingAspsp): EnableBankingPsuType[] {
  const types = bank.psu_types?.filter(
    (type): type is EnableBankingPsuType => type === "personal" || type === "business",
  );
  return types?.length ? [...new Set(types)] : ["personal"];
}

// Enable Banking /aspsps reports maximum_consent_validity in seconds.
export function bankConsentLimit(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0) return null;
  const days = Math.floor(seconds / 86400);
  if (!days) return "under a day";
  return `${days} day${days === 1 ? "" : "s"}`;
}

export function buildConnectHref(
  expectedOrigin: string | null,
  bank: EnableBankingAspsp,
  psuType: EnableBankingPsuType,
) {
  const params = new URLSearchParams({ country: bank.country, name: bank.name, psuType });
  const path = `/api/enable-banking/connect?${params}`;
  return expectedOrigin ? new URL(path, expectedOrigin).toString() : path;
}
