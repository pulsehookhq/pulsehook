/**
 * Cursor-based pagination (spec §21: "prefer cursor-based pagination where
 * data volumes justify it"; event/delivery listings are unbounded-growth
 * tables, so they always use cursors — never offset).
 */
export interface CursorPage {
  cursor?: string;
  limit: number;
}

export interface PaginatedResult<T> {
  items: T[];
  nextCursor: string | null;
}

export const DEFAULT_PAGE_SIZE = 25;

export const MAX_PAGE_SIZE = 200;

export function normalizePageLimit(limit: number | undefined): number {
  if (!limit || limit <= 0) return DEFAULT_PAGE_SIZE;

  return Math.min(limit, MAX_PAGE_SIZE);
}
