/** Headers arrive from Node's HTTP layer as string | string[] | undefined depending on repetition; normalize to a single lowercase-first value. */
export function firstHeader(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name];

  if (value === undefined) return null;

  return Array.isArray(value) ? (value[0] ?? null) : value;
}
