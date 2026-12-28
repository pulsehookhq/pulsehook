import type { Model, QueryFilter } from "mongoose";
import { InvalidCursorError, normalizePageLimit, type CursorPage, type PaginatedResult } from "@pulsehook/core";
import { decodeCursor, encodeCursor } from "../cursor";

/**
 * Keyset pagination over (createdAt desc, _id desc), the same order the
 * Postgres adapter uses. The cursor names the last row of the previous page;
 * the next page starts strictly after it.
 */
export async function seekPage<TDoc extends { _id: string; createdAt: Date }, TDomain>(
  model: Model<TDoc>,
  baseFilter: Record<string, unknown>,
  page: CursorPage,
  mapper: (doc: TDoc) => TDomain,
): Promise<PaginatedResult<TDomain>> {
  const limit = normalizePageLimit(page.limit);
  let filter: Record<string, unknown> = baseFilter;

  if (page.cursor) {
    const anchor = await model
      .findOne({ ...baseFilter, _id: decodeCursor(page.cursor) } as QueryFilter<TDoc>, { createdAt: 1 })
      .lean<{ _id: string; createdAt: Date }>()
      .exec();

    if (!anchor) {
      // Distinct from "no more results": the anchor row was deleted since
      // the cursor was issued. Returning an empty page here would silently
      // truncate every older row instead of telling the caller to restart.
      throw new InvalidCursorError("Pagination cursor no longer exists; restart from the first page");
    }

    filter = {
      $and: [
        baseFilter,
        {
          $or: [{ createdAt: { $lt: anchor.createdAt } }, { createdAt: anchor.createdAt, _id: { $lt: anchor._id } }],
        },
      ],
    };
  }

  const docs = await model
    .find(filter as QueryFilter<TDoc>)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean<TDoc[]>()
    .exec();

  const hasMore = docs.length > limit;
  const pageDocs = docs.slice(0, limit);

  return {
    items: pageDocs.map(mapper),
    nextCursor: hasMore && pageDocs.length > 0 ? encodeCursor(pageDocs[pageDocs.length - 1]!._id) : null,
  };
}

export function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number })?.code === 11000;
}
