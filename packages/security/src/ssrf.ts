import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { promisify } from "node:util";
import * as net from "node:net";
import * as tls from "node:tls";
import type { buildConnector } from "undici";
import { SsrfBlockedError } from "@pulsehook/core";
import { isBlockedIp, isHardBlockedIp, isIpInCidr } from "./cidr";

const dnsLookupAsync = promisify(dnsLookup);

/**
 * DNS could not produce any address for the host. Deliberately NOT an
 * SsrfBlockedError: a resolver timeout/SERVFAIL is transient and must be
 * retried, whereas an SSRF policy violation is permanent. Conflating them
 * would dead-letter events on a DNS blip.
 */
export class DnsResolutionError extends Error {
  constructor(
    message: string,
    public readonly hostname: string,
    public readonly code: string | undefined,
  ) {
    super(message);
    this.name = "DnsResolutionError";
  }
}

export interface SsrfPolicy {
  /** Allow plain http:// destinations. Config-layer already forbids this in production (spec §11.4). */
  allowHttp: boolean;
  /**
   * Escape hatch for local development/tests ONLY — disables private-range
   * blocking (hard-blocked metadata/link-local addresses stay blocked).
   * Config throws if this is true under NODE_ENV=production.
   */
  allowPrivateNetwork: boolean;
  /**
   * Operator-controlled CIDRs that ARE permitted even though they fall in a
   * private range — the production mechanism for delivering to internal
   * services (PulseHook's primary consumer). Tenants cannot set this; it is
   * process configuration. Hard-blocked addresses stay blocked even if an
   * entry here covers them.
   */
  privateNetworkAllowlist?: readonly string[];
  maxRedirects: number;
}

/** Single decision point for "may we connect to this resolved address?". */
export function isAddressBlocked(
  ip: string,
  policy: Pick<SsrfPolicy, "allowPrivateNetwork" | "privateNetworkAllowlist">,
): boolean {
  if (isHardBlockedIp(ip)) return true;

  if (!isBlockedIp(ip)) return false;

  if (policy.allowPrivateNetwork) return false;

  return !(policy.privateNetworkAllowlist ?? []).some((cidr) => isIpInCidr(ip, cidr));
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Injectable so unit tests can simulate DNS rebinding / multi-answer scenarios without a real resolver. */
export type DnsResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const defaultDnsResolver: DnsResolver = async (hostname) => {
  // `dns.lookup` (not `dns.resolve4/6`) deliberately: it consults /etc/hosts
  // the same way the eventual TCP connect would, so a locally-mapped hostname
  // (e.g. "localhost" or an operator-added /etc/hosts entry) can't bypass the
  // check by skipping straight DNS resolution (spec §11: "do not rely on a
  // hostname blacklist" — this closes the equivalent hosts-file gap).
  const results: LookupAddress[] = await dnsLookupAsync(hostname, { all: true, verbatim: true });

  return results.map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
};

export interface ValidatedDestination {
  url: URL;
  /** Every resolved address, all of which passed validation (fail-closed: if any address is blocked, resolution as a whole is rejected). */
  resolvedAddresses: ResolvedAddress[];
  /**
   * The first validated address. The outbound connection is pinned to the validated addresses only (this one first,
   * then the others as fallbacks, spec §11.2 DNS rebinding defense).
   */
  pinnedAddress: ResolvedAddress;
}

const ALLOWED_PROTOCOLS_HTTPS_ONLY = new Set(["https:"]);
const ALLOWED_PROTOCOLS_WITH_HTTP = new Set(["https:", "http:"]);

/**
 * Full SSRF validation pipeline for one URL (spec §11, steps 1-4). Does NOT
 * handle redirects — see `ssrfSafeRequest` for the redirect loop, which
 * re-runs this entire pipeline on every hop.
 */
export async function validateDestination(
  rawUrl: string,
  policy: SsrfPolicy,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<ValidatedDestination> {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(`Destination is not a valid URL: ${redactUrl(rawUrl)}`);
  }

  const allowedProtocols = policy.allowHttp ? ALLOWED_PROTOCOLS_WITH_HTTP : ALLOWED_PROTOCOLS_HTTPS_ONLY;

  if (!allowedProtocols.has(url.protocol)) {
    throw new SsrfBlockedError(`Protocol "${url.protocol}" is not permitted for outbound delivery`);
  }

  const hostname = unbracketHost(url.hostname);

  // If the host is already a literal IP, validate it directly without a DNS round-trip.
  if (net.isIP(hostname)) {
    const family = net.isIP(hostname) as 4 | 6;

    if (isAddressBlocked(hostname, policy)) {
      throw new SsrfBlockedError(`Destination IP ${redact(hostname)} is in a blocked range`);
    }

    const address = { address: hostname, family };

    return { url, resolvedAddresses: [address], pinnedAddress: address };
  }

  let resolved: ResolvedAddress[];

  try {
    resolved = await resolver(hostname);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    throw new DnsResolutionError(
      `DNS resolution failed for host "${hostname}": ${(err as Error).message}`,
      hostname,
      code,
    );
  }

  if (resolved.length === 0) {
    throw new DnsResolutionError(`DNS resolution for host "${hostname}" returned no addresses`, hostname, undefined);
  }

  // Fail closed: if ANY resolved address is blocked, reject the whole
  // hostname. A multi-answer/round-robin DNS response that mixes public and
  // private addresses is exactly the DNS-rebinding shape we must not trust
  // (spec §11.2) — we do not get to pick "the good one".
  const blocked = resolved.find((r) => isAddressBlocked(r.address, policy));

  if (blocked) {
    throw new SsrfBlockedError(`Host "${hostname}" resolves to a blocked address (${redact(blocked.address)})`);
  }

  // Pin to one specific, already-validated address. Everything downstream
  // (the actual socket connect) MUST use this address, not re-resolve the
  // hostname — that authoritative-pinning is what defeats DNS rebinding.
  const pinnedAddress = resolved[0]!;

  return { url, resolvedAddresses: resolved, pinnedAddress };
}

/**
 * WHATWG URL keeps IPv6 literals bracketed (`new URL("https://[::1]/").hostname === "[::1]"`).
 * Strip them so the literal is recognised as an IP and checked against the
 * blocklist directly, rather than being handed to DNS as a "hostname".
 */
export function unbracketHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function redact(ip: string): string {
  return ip;
}

function redactUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);

    return `${u.protocol}//${u.hostname}${u.port ? ":" + u.port : ""}`;
  } catch {
    return "<unparseable>";
  }
}

/** RFC 8305 suggests 250 ms between staggered connection attempts. */
export const DEFAULT_CONNECT_ATTEMPT_DELAY_MS = 250;

/** More candidates than this adds latency and load without adding resilience. */
export const MAX_CONNECT_ATTEMPTS = 4;

export interface PinnedConnectorOptions {
  /** How long to wait for one attempt before starting the next one (the first attempt is never delayed). */
  attemptDelayMs?: number;
  maxAttempts?: number;
}

/**
 * Orders candidate addresses as RFC 8305 ("Happy Eyeballs") asks: the first address's family first, then
 * alternating families, each in the order the resolver gave. A hostname with only one family keeps its order.
 */
export function orderCandidateAddresses(addresses: readonly string[]): string[] {
  const unique = [...new Set(addresses)];
  const first = unique[0];

  if (first === undefined) return [];

  const firstFamily = net.isIP(first);
  const same = unique.filter((a) => net.isIP(a) === firstFamily);
  const other = unique.filter((a) => net.isIP(a) !== firstFamily);
  const out: string[] = [];

  for (let i = 0; i < Math.max(same.length, other.length); i++) {
    if (i < same.length) out.push(same[i]!);

    if (i < other.length) out.push(other[i]!);
  }

  return out;
}

/**
 * Builds an undici-compatible `connect` function that ignores whatever
 * hostname undici would otherwise resolve and dials only the pre-validated
 * addresses, while still presenting the original hostname as TLS SNI /
 * `servername` so certificate validation against the real hostname still
 * works. This is the mechanism (spec §11.2) that makes DNS-rebinding
 * ineffective: there is no second, unvalidated DNS lookup between "we
 * checked the address" and "we opened the socket".
 *
 * `pinned` is one address, or every address the hostname resolved to (all of
 * which `validateDestination` has already checked; it rejects the whole
 * hostname if any is blocked). With several, connection attempts are
 * staggered as in RFC 8305: the first starts at once, the next starts when
 * the previous fails or after `attemptDelayMs`, the first to connect wins and
 * the rest are destroyed. A dead or unroutable address (an unreachable IPv6
 * path, one node of a round-robin) therefore costs a fraction of a second
 * instead of the whole connect timeout, and the connection is still only ever
 * to an address that was validated.
 */
export function buildPinnedConnector(
  pinned: string | readonly string[],
  connectTimeoutMs: number,
  options: PinnedConnectorOptions = {},
): buildConnector.connector {
  const attemptDelayMs = options.attemptDelayMs ?? DEFAULT_CONNECT_ATTEMPT_DELAY_MS;

  const addresses = orderCandidateAddresses(typeof pinned === "string" ? [pinned] : pinned).slice(
    0,
    options.maxAttempts ?? MAX_CONNECT_ATTEMPTS,
  );

  return function pinnedConnect(connectOptions: buildConnector.Options, callback: buildConnector.Callback): void {
    const isTls = connectOptions.protocol === "https:";
    // `options.port` mirrors `URL#port`: "" when the URL omits an explicit
    // port. Default it the same way undici's own connector does, otherwise
    // every default-port destination (i.e. almost all real webhook URLs)
    // hits `net.connect`/`tls.connect` with `port: NaN` and throws.
    const port = connectOptions.port ? Number.parseInt(connectOptions.port, 10) : isTls ? 443 : 80;
    const sockets = new Set<net.Socket | tls.TLSSocket>();
    let settled = false;
    let nextIndex = 0;
    let inFlight = 0;
    let lastError: Error | null = null;
    let stagger: NodeJS.Timeout | undefined;

    const finish = (err: Error | null, winner: net.Socket | tls.TLSSocket | null) => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      clearTimeout(stagger);

      for (const s of sockets) if (s !== winner) s.destroy();

      if (err) callback(err, null);
      else callback(null, winner!);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Connect timeout after ${connectTimeoutMs}ms to pinned address ${addresses.join(", ")}`), null);
    }, connectTimeoutMs);

    const attemptFailed = (err: Error) => {
      lastError = err;
      inFlight -= 1;

      if (settled) return;

      if (nextIndex < addresses.length) startNext();
      else if (inFlight === 0) finish(lastError, null);
    };

    const startNext = () => {
      clearTimeout(stagger);

      if (settled || nextIndex >= addresses.length) return;

      const address = addresses[nextIndex++]!;

      inFlight += 1;
      let socket: net.Socket | tls.TLSSocket;

      try {
        socket = isTls
          ? tls.connect({
              host: address,
              port,
              // SNI must be a DNS name; RFC 6066 forbids IP literals as ServerName.
              ...(net.isIP(unbracketHost(connectOptions.servername ?? connectOptions.hostname))
                ? {}
                : { servername: connectOptions.servername ?? connectOptions.hostname }),
              // Certificate hostname verification is checked against `servername`
              // (the original hostname), not the IP we physically dialed.
            })
          : net.connect({ host: address, port });
      } catch (err) {
        // A synchronous throw here (e.g. an invalid port) must not escape:
        // the timer above is already scheduled, and an uninitialized `socket`
        // would previously crash the process when the timer fired.
        attemptFailed(err as Error);

        return;
      }

      sockets.add(socket);

      socket.once("error", (err) => {
        sockets.delete(socket);
        attemptFailed(err);
      });

      socket.once(isTls ? "secureConnect" : "connect", () => finish(null, socket));

      if (nextIndex < addresses.length) stagger = setTimeout(startNext, attemptDelayMs);
    };

    startNext();
  };
}
