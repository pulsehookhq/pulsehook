const ADDRESS_CHAIN = /^[0-9A-Fa-f.:, ]{1,512}$/;

/**
 * The X-Forwarded-For chain this server received, to pass on to the API so it
 * can tell users apart (sign-in throttling, audit). The API believes it only
 * for the hops TRUST_PROXY names; anything but a list of addresses is dropped.
 */
export function forwardedFor(incoming: { get(name: string): string | null }): Record<string, string> {
  const chain = incoming.get("x-forwarded-for")?.trim();

  return chain && ADDRESS_CHAIN.test(chain) ? { "x-forwarded-for": chain } : {};
}
