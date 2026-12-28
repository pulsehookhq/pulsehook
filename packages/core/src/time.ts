/** Time unit conversions. Use these instead of bare 1000 / 60_000 / 86_400_000 so the unit of every duration is visible. */
export const MS_PER_SECOND = 1000;

export const SECONDS_PER_MINUTE = 60;

export const MINUTES_PER_HOUR = 60;

export const HOURS_PER_DAY = 24;

export const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND;

export const MS_PER_HOUR = MINUTES_PER_HOUR * MS_PER_MINUTE;

export const MS_PER_DAY = HOURS_PER_DAY * MS_PER_HOUR;

export const SECONDS_PER_HOUR = MINUTES_PER_HOUR * SECONDS_PER_MINUTE;

export const SECONDS_PER_DAY = HOURS_PER_DAY * SECONDS_PER_HOUR;

/** Start of the UTC day containing `at`. Usage aggregates are bucketed by these days. */
export function utcDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}
