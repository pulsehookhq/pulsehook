const PERCENT = 100;

const DECIMAL_SCALE = 10;

/** `part` as a percentage of `whole`, rounded to one decimal place (12.3). */
export function percentOf(part: number, whole: number): number {
  return Math.round((part / whole) * PERCENT * DECIMAL_SCALE) / DECIMAL_SCALE;
}
