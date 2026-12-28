import { describe, expect, it } from "vitest";
import { encodeCursor, decodeCursor } from "./cursor";

describe("cursor encode/decode", () => {
  it("round-trips an id", () => {
    const id = "clv1a2b3c4d5e6f7g8h9";

    expect(decodeCursor(encodeCursor(id))).toBe(id);
  });

  it("produces a URL-safe string", () => {
    const cursor = encodeCursor("some-id-with-special-chars-😀");

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
