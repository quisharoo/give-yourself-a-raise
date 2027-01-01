import {
  enableBankingAccountDetailsSchema,
  type AccountRefStability,
  type EnableBankingAccountDetails,
  type EnableBankingSession,
} from "./enable-banking/types";
import { createHmac } from "node:crypto";
import { z } from "zod";

export const accountRefSchema = z.string().regex(/^acc_[A-Za-z0-9_-]{43}$/);

const aliasPairs = z.array(z.tuple([accountRefSchema, accountRefSchema]));

// Never let a repeated source silently choose a target by configuration order.
export function privateAccountAliases() {
  const aliases = new Map<string, string>();
  const raw = process.env.BANK_ACCOUNT_REF_ALIASES?.trim();
  if (!raw) return aliases;
  try {
    const pairs = aliasPairs.parse(JSON.parse(raw));
    const targets = new Set(pairs.map(([, target]) => target));
    for (const [old, target] of pairs) {
      if (targets.has(old) || aliases.has(old)) return new Map<string, string>();
      aliases.set(old, target);
    }
  } catch {
    // Invalid private configuration must never leak identifiers or block reads.
    return new Map<string, string>();
  }
  return aliases;
}

export interface TransactionIdentity {
  ref: string | null;
  supported: boolean;
  reason: string | null;
  evidence: string | null;
}

export function stableRef(
  subject: string,
  kind: "acc" | "txn",
  identity: string,
) {
  const encoded = process.env.BANK_CONNECTION_ENCRYPTION_KEY?.trim();
  if (!encoded || Buffer.from(encoded, "base64").length !== 32)
    throw new Error(
      "A valid bank encryption key is required for stable classification references.",
    );
  return `${kind}_${createHmac("sha256", Buffer.from(encoded, "base64"))
    .update(JSON.stringify(["classification-v1", subject, kind, identity]))
    .digest("base64url")}`;
}

export interface ResolvedAccountIdentity {
  details?: EnableBankingAccountDetails;
  stableIdentity?: string;
  legacyStableIdentity?: string;
  refStability: AccountRefStability;
}

/** The account-details response, or "unavailable" when the request failed. */
export type AccountDetailsResult = { raw: unknown } | "unavailable";

/**
 * Resolve against the provider's session account list, which carries the
 * reconnect-stable primary hash even when account details cannot be fetched.
 */
export function resolveSessionAccounts(
  session: EnableBankingSession,
  provider: string,
  country: string,
  results: AccountDetailsResult[],
) {
  const identities = resolveAccountIdentities(
    provider,
    country,
    results,
    session.accounts.map((entry) => {
      const uid = typeof entry === "string" ? entry : entry.uid;
      const matches = session.accounts_data?.filter((item) => item.uid === uid);
      return matches?.length === 1 ? matches[0].identification_hash : undefined;
    }),
  );
  return session.accounts.map((entry, index) => ({
    uid: typeof entry === "string" ? entry : entry.uid,
    name: typeof entry === "string" ? undefined : entry.name,
    ...identities[index],
  }));
}

export function resolveAccountIdentities(
  provider: string,
  country: string,
  results: AccountDetailsResult[],
  sessionHashes: Array<string | undefined> = [],
): ResolvedAccountIdentity[] {
  const resolved = results.map((result, index): ResolvedAccountIdentity => {
    const parsed =
      result === "unavailable"
        ? undefined
        : enableBankingAccountDetailsSchema.safeParse(result.raw);
    const details = parsed?.success ? parsed.data : undefined;
    const sessionHash = enableBankingAccountDetailsSchema.shape.identification_hash
      .safeParse(sessionHashes[index]);
    const hash =
      (sessionHash.success ? sessionHash.data : undefined) ??
      details?.identification_hash;
    if (!hash) {
      const refStability =
        result === "unavailable"
          ? "details_unavailable"
          : details ? "no_identification_hash" : "details_invalid";
      return { details, refStability };
    }
    const legacyStableIdentity =
      details?.identification_hash === hash
        ? JSON.stringify([
            provider, country, hash,
            details.currency ?? null,
            details.cash_account_type ?? null,
          ])
        : undefined;
    return {
      details,
      refStability: "stable",
      stableIdentity: JSON.stringify(["provider-account-v2", provider, country, hash]),
      legacyStableIdentity,
    };
  });
  const primaryCounts = new Map<string, number>();
  const legacyCounts = new Map<string, number>();
  for (const { stableIdentity, legacyStableIdentity } of resolved) {
    if (stableIdentity) primaryCounts.set(stableIdentity, (primaryCounts.get(stableIdentity) ?? 0) + 1);
    if (legacyStableIdentity) legacyCounts.set(legacyStableIdentity, (legacyCounts.get(legacyStableIdentity) ?? 0) + 1);
  }
  return resolved.map((account) => {
    const { stableIdentity, legacyStableIdentity, details } = account;
    if (!stableIdentity || primaryCounts.get(stableIdentity) === 1) return account;
    // Some distinct accounts shared a bank hash in the old scheme. Preserve
    // established refs only if details disambiguate every account in that group.
    const group = resolved.filter((item) => item.stableIdentity === stableIdentity);
    if (
      legacyStableIdentity &&
      legacyCounts.get(legacyStableIdentity) === 1 &&
      group.every((item) => item.legacyStableIdentity)
    )
      return { details, stableIdentity: legacyStableIdentity, refStability: "stable" };
    return { details, refStability: "duplicate_identity" };
  });
}
