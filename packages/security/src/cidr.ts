import { isIPv4, isIPv6 } from "node:net";

/**
 * IP-range blocking for SSRF defense (spec §11). Covers the minimum required
 * ranges plus the cloud metadata address, expressed as CIDR blocks so
 * additions/audits stay declarative rather than scattered boolean checks.
 */

export const BLOCKED_IPV4_CIDRS = [
  "0.0.0.0/8", // "this network" / unspecified
  "10.0.0.0/8", // RFC1918 private
  "100.64.0.0/10", // carrier-grade NAT (RFC6598)
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local (includes 169.254.169.254 cloud metadata)
  "172.16.0.0/12", // RFC1918 private
  "192.0.0.0/24", // IETF protocol assignments (RFC6890)
  "192.0.2.0/24", // TEST-NET-1 documentation (RFC5737)
  "192.88.99.0/24", // deprecated 6to4 relay anycast (RFC7526)
  "192.168.0.0/16", // RFC1918 private
  "198.18.0.0/15", // benchmarking (RFC2544)
  "198.51.100.0/24", // TEST-NET-2 documentation (RFC5737)
  "203.0.113.0/24", // TEST-NET-3 documentation (RFC5737)
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved
] as const;

export const BLOCKED_IPV6_CIDRS = [
  "::1/128", // loopback
  "::/128", // unspecified
  "::/96", // deprecated IPv4-compatible addresses (::a.b.c.d, RFC4291): carry an IPv4 address that must not be reachable this way
  "100::/64", // discard-only (RFC6666)
  "2001::/23", // IETF protocol assignments (RFC2928), including Teredo 2001::/32, which embeds an IPv4 server and client
  "2001:db8::/32", // documentation (RFC3849)
  "2002::/16", // 6to4 (RFC3056): embeds an IPv4 address in bits 16-47
  "fc00::/7", // unique local (RFC4193)
  "fe80::/10", // link-local
  "fec0::/10", // deprecated site-local (RFC3879)
  "ff00::/8", // multicast
  "::ffff:0:0/96", // IPv4-mapped IPv6 — unwrapped and re-checked against IPv4 rules separately, this catches any that slip through as literal v6
  "64:ff9b::/96", // NAT64 well-known prefix — can carry an embedded IPv4 address that must also be range-checked
  "64:ff9b:1::/48", // local-use NAT64 prefix (RFC8215): the same embedding, operator-defined
] as const;

/** Explicit deny-list beyond generic ranges — defense in depth, not relying on hostname blocking (spec §11.1). */
export const BLOCKED_LITERAL_IPS = new Set(["169.254.169.254", "::ffff:169.254.169.254", "fd00:ec2::254"]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map(Number);

  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }

  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function ipv4InCidr(ip: string, cidr: string): boolean {
  const [range, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const ipInt = ipv4ToInt(ip);
  const rangeInt = ipv4ToInt(range!);

  if (bits === 0) return true;

  const mask = bits === 32 ? 0xffffffff : (~0 << (32 - bits)) >>> 0;

  return (ipInt & mask) === (rangeInt & mask);
}

function ipv6ToBigInt(ip: string): bigint {
  const expanded = expandIpv6(ip);

  return expanded.reduce((acc, group) => (acc << 16n) | BigInt(group), 0n);
}

/** Expands an IPv6 address (handling "::" compression and embedded IPv4 tails) into 8 16-bit groups. */
function expandIpv6(ip: string): number[] {
  let addr = ip;
  // Handle embedded IPv4 tail, e.g. ::ffff:192.168.0.1
  const ipv4TailMatch = addr.match(/(?:^|:)(\d+\.\d+\.\d+\.\d+)$/);

  if (ipv4TailMatch) {
    const v4 = ipv4TailMatch[1]!;
    const v4Int = ipv4ToInt(v4);
    const hi = (v4Int >>> 16) & 0xffff;
    const lo = v4Int & 0xffff;

    addr = addr.slice(0, addr.length - v4.length) + hi.toString(16) + ":" + lo.toString(16);
  }

  const [head, tail] = addr.split("::");
  const headParts = head ? head.split(":").filter((p) => p.length > 0) : [];
  const tailParts = tail ? tail.split(":").filter((p) => p.length > 0) : [];

  if (!addr.includes("::")) {
    const parts = addr.split(":");

    if (parts.length !== 8) throw new Error(`Invalid IPv6 address: ${ip}`);

    return parts.map((p) => parseInt(p, 16));
  }

  const missing = 8 - headParts.length - tailParts.length;

  if (missing < 0) throw new Error(`Invalid IPv6 address: ${ip}`);

  const groups = [...headParts, ...Array(missing).fill("0"), ...tailParts];

  return groups.map((p) => parseInt(p || "0", 16));
}

function ipv6InCidr(ip: string, cidr: string): boolean {
  const [range, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const ipBig = ipv6ToBigInt(ip);
  const rangeBig = ipv6ToBigInt(range!);

  if (bits === 0) return true;

  const mask = bits === 128 ? (1n << 128n) - 1n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);

  return (ipBig & mask) === (rangeBig & mask);
}

/**
 * Normalizes an IPv4-mapped IPv6 address (::ffff:a.b.c.d) to its plain IPv4
 * form so downstream checks can't be bypassed by re-encoding a private IPv4
 * address as IPv6 (spec §11: "consider IPv4-mapped IPv6 and equivalent
 * normalized representations").
 */
export function normalizeIpAddress(ip: string): { family: "ipv4" | "ipv6"; normalized: string } {
  const trimmed = ip.trim().toLowerCase();
  const mappedMatch = trimmed.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);

  if (mappedMatch) {
    return { family: "ipv4", normalized: mappedMatch[1]! };
  }

  const mappedHexMatch = trimmed.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);

  if (mappedHexMatch && !isIPv4(trimmed)) {
    const hi = parseInt(mappedHexMatch[1]!, 16);
    const lo = parseInt(mappedHexMatch[2]!, 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

    return { family: "ipv4", normalized: v4 };
  }

  if (isIPv4(trimmed)) return { family: "ipv4", normalized: trimmed };

  if (isIPv6(trimmed)) return { family: "ipv6", normalized: trimmed };

  throw new Error(`Not a valid IP address: ${ip}`);
}

/** Returns true if the (already-normalized) IP falls in any blocked range or literal deny entry. */
export function isBlockedIp(rawIp: string): boolean {
  const { family, normalized } = normalizeIpAddress(rawIp);

  if (BLOCKED_LITERAL_IPS.has(rawIp) || BLOCKED_LITERAL_IPS.has(normalized)) {
    return true;
  }

  if (family === "ipv4") {
    return BLOCKED_IPV4_CIDRS.some((cidr) => ipv4InCidr(normalized, cidr));
  }

  // IPv6: check native v6 ranges, AND unwrap embedded v4 (::ffff:.., 64:ff9b::/96) for v4 range checks.
  if (BLOCKED_IPV6_CIDRS.some((cidr) => ipv6InCidr(normalized, cidr))) {
    return true;
  }

  const nat64Match = normalized.match(/^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);

  if (nat64Match) {
    const hi = parseInt(nat64Match[1]!, 16);
    const lo = parseInt(nat64Match[2]!, 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

    return BLOCKED_IPV4_CIDRS.some((cidr) => ipv4InCidr(v4, cidr));
  }

  return false;
}

/**
 * Addresses that are NEVER a legitimate delivery destination, regardless of
 * any operator allowlist or `allowPrivateNetwork`: cloud instance-metadata
 * endpoints (AWS/GCP/Azure/Oracle 169.254.169.254, AWS IPv6 fd00:ec2::254,
 * Alibaba 100.100.100.200) and the whole link-local ranges they live in.
 * Reaching these from a webhook worker is the classic credential-theft SSRF
 * (spec §11.1), so no configuration can open them.
 */
const HARD_BLOCKED_IPV4_CIDRS = ["169.254.0.0/16", "100.100.100.200/32"] as const;
const HARD_BLOCKED_IPV6_CIDRS = ["fe80::/10", "fd00:ec2::254/128"] as const;

export function isHardBlockedIp(rawIp: string): boolean {
  const { family, normalized } = normalizeIpAddress(rawIp);

  if (family === "ipv4") {
    return HARD_BLOCKED_IPV4_CIDRS.some((cidr) => ipv4InCidr(normalized, cidr));
  }

  return HARD_BLOCKED_IPV6_CIDRS.some((cidr) => ipv6InCidr(normalized, cidr));
}

/** True if `rawIp` falls inside `cidr`. IPv4-mapped IPv6 addresses are compared as IPv4. Mismatched families never match. */
export function isIpInCidr(rawIp: string, cidr: string): boolean {
  const { family, normalized } = normalizeIpAddress(rawIp);
  const [range] = cidr.split("/");

  if (!range) return false;

  const cidrIsV4 = isIPv4(range);

  if (family === "ipv4" && cidrIsV4) return ipv4InCidr(normalized, cidr);

  if (family === "ipv6" && !cidrIsV4 && isIPv6(range)) return ipv6InCidr(normalized, cidr);

  return false;
}

/** Validates operator-supplied allowlist entries at startup so a typo fails fast instead of silently allowing nothing (or everything). */
export function assertValidCidr(cidr: string): void {
  const [range, bits, extra] = cidr.split("/");
  const n = Number(bits);

  if (extra !== undefined || !range || bits === undefined || !Number.isInteger(n)) {
    throw new Error(`Invalid CIDR "${cidr}"`);
  }

  if (isIPv4(range) ? n < 0 || n > 32 : isIPv6(range) ? n < 0 || n > 128 : true) {
    throw new Error(`Invalid CIDR "${cidr}"`);
  }
}
