import { TransactionInputError, validCalendarDate } from "@/lib/transactions";

export const DEFAULT_ANALYSIS_WINDOW_DAYS = 90;

export function dateRange(dateFrom: string, dateTo: string) {
  if (!validCalendarDate(dateFrom) || !validCalendarDate(dateTo))
    throw new TransactionInputError(
      "Dates must be real calendar dates in YYYY-MM-DD format.",
    );
  const days = (Date.parse(dateTo) - Date.parse(dateFrom)) / 86400000;
  if (days < 0)
    throw new TransactionInputError("date_from must be on or before date_to.");
  if (days > 366)
    throw new TransactionInputError(
      "A bank-data request cannot span more than 366 days.",
    );
  return { dateFrom, dateTo, windowDays: Math.max(1, days) };
}

export function defaultDateRange(days: number, now = Date.now()) {
  return {
    date_from: new Date(now - days * 86400000).toISOString().slice(0, 10),
    date_to: new Date(now).toISOString().slice(0, 10),
  };
}

export function dashboardDates(params: URLSearchParams, now = Date.now()) {
  const defaults = defaultDateRange(DEFAULT_ANALYSIS_WINDOW_DAYS, now);
  return {
    dateFrom: params.get("dateFrom")?.trim() ?? defaults.date_from,
    dateTo: params.get("dateTo")?.trim() ?? defaults.date_to,
  };
}
