import { z } from "zod";

type Read = (
  name: "get_connection_status" | "get_account_summary" | "find_transactions",
  args: Record<string, unknown>,
) => Promise<unknown>;

const envelope = z.object({
  consent: z.object({ state: z.string(), expires_at: z.string().nullable() }).optional(),
  error: z.object({ code: z.string() }).optional(),
});
const account = z.object({
  account_ref: z.string().min(1),
  account_ref_stability: z.literal("stable"),
  balances: z.array(z.object({
    amount_decimal: z.string(), currency: z.string(), type: z.string().nullable(),
    reference_date: z.string().nullable(), last_change_date_time: z.string().nullable(),
  })),
});
const transaction = z.object({
  transaction_ref: z.string().min(1), override_supported: z.literal(true),
  account_ref: z.string(), date: z.iso.date(),
  booking_date: z.iso.date().nullable(), value_date: z.iso.date().nullable(),
  amount_decimal: z.string(), currency: z.string(), status: z.string(),
  merchant: z.string(), raw_descriptor: z.string(), purpose: z.string(),
  project: z.string().nullable(), flow_kind: z.string(), matched_rule_id: z.string().nullable(),
});
const page = z.object({
  transactions: z.array(transaction), next_cursor: z.string().min(1).nullable(),
  matched_count: z.number().int().nonnegative(), status: z.literal("all"),
});

export type Batch = { day: string; expiry?: string | null } & (
  | { result: "ok"; transactions: z.infer<typeof transaction>[]; accounts: z.infer<typeof account>[] }
  | { result: "stale" | "consent_expired" }
);

export async function collect(read: Read, now: Date, backfillFrom?: string): Promise<Batch> {
  const day = now.toISOString().slice(0, 10);
  const start = new Date(now.getTime() - 13 * 86400000).toISOString().slice(0, 10);
  const range = { date_from: start, date_to: day };
  let expiry: string | null | undefined;
  let expired = false;

  async function checked(...args: Parameters<Read>) {
    const data = await read(...args);
    const { error, consent } = envelope.parse(data);
    if (consent) expiry = consent.expires_at;
    expired = error?.code === "consent_expired" || consent?.state === "expired";
    if (expired || error) throw new Error("Bank read failed");
    return data;
  }

  try {
    z.object({ connected: z.literal(true), provider: z.literal("Revolut") })
      .parse(await checked("get_connection_status", {}));
    const accounts = z.object({ accounts: z.array(account).min(1) })
      .parse(await checked("get_account_summary", range)).accounts;
    const refs = new Set(accounts.map(a => a.account_ref));
    if (refs.size !== accounts.length) throw new Error("Duplicate account");

    if (backfillFrom && z.iso.date().parse(backfillFrom) < start) range.date_from = backfillFrom;
    const transactions: z.infer<typeof transaction>[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let count: number | undefined;
    do {
      const result = page.parse(await checked("find_transactions", {
        ...range, account_refs: [...refs], status: "all", detail: "full", cursor: cursor ?? undefined,
      }));
      count ??= result.matched_count;
      for (const row of result.transactions) {
        if (!refs.has(row.account_ref) || seen.has(row.transaction_ref))
          throw new Error("Ambiguous identity");
        seen.add(row.transaction_ref);
        transactions.push(row);
      }
      cursor = result.next_cursor;
      if (result.matched_count !== count || (cursor && !result.transactions.length))
        throw new Error("Inconsistent page");
    } while (cursor);
    if (transactions.length !== count) throw new Error("Incomplete read");
    return { day, expiry, result: "ok", accounts, transactions };
  } catch {
    return { day, expiry, result: expired ? "consent_expired" : "stale" };
  }
}
