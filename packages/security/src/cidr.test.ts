import { describe, expect, it } from "vitest";
import { assertValidCidr, isBlockedIp, isHardBlockedIp, isIpInCidr, normalizeIpAddress } from "./cidr";

describe("isBlockedIp — IPv4", () => {
  const blocked = [
    "127.0.0.1", // loopback
    "10.0.0.5", // RFC1918
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "169.254.1.1", // link-local
    "0.0.0.0",
    "100.64.0.1", // CGNAT
    "198.18.0.1", // benchmarking
    "192.0.0.8", // IETF protocol assignments
    "192.0.2.1", // TEST-NET-1
    "198.51.100.7", // TEST-NET-2
    "203.0.113.200", // TEST-NET-3
    "192.88.99.1", // 6to4 relay anycast
    "224.0.0.1", // multicast
    "240.0.0.1", // reserved
  ];

  for (const ip of blocked) {
    it(`blocks ${ip}`, () => {
      expect(isBlockedIp(ip)).toBe(true);
    });
  }

  const allowed = [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.1",
    // Just outside each added range
    "192.0.1.1",
    "192.0.3.1",
    "192.88.98.1",
    "192.88.100.1",
    "198.51.99.1",
    "198.51.101.1",
    "203.0.112.1",
    "203.0.114.1",
  ];

  for (const ip of allowed) {
    it(`allows public ${ip}`, () => {
      expect(isBlockedIp(ip)).toBe(false);
    });
  }
});

describe("isBlockedIp — IPv6", () => {
  const blocked = [
    "::1", // loopback
    "fe80::1", // link-local
    "fc00::1", // unique local
    "fd00::abcd", // unique local
    "::ffff:127.0.0.1", // IPv4-mapped loopback
    "::ffff:169.254.169.254", // IPv4-mapped cloud metadata
    "::ffff:10.0.0.1", // IPv4-mapped private
    "64:ff9b::a9fe:a9fe", // NAT64-embedded 169.254.169.254
    "ff02::1", // multicast
    "::7f00:1", // IPv4-compatible 127.0.0.1
    "::a00:1", // IPv4-compatible 10.0.0.1
    "100::1", // discard-only
    "2001::1", // Teredo / IETF protocol assignments
    "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo address
    "2001:db8::1", // documentation
    "2002:7f00:1::1", // 6to4 embedding 127.0.0.1
    "2002:a9fe:a9fe::1", // 6to4 embedding the cloud metadata address
    "fec0::1", // deprecated site-local
    "64:ff9b:1::a00:1", // local-use NAT64 embedding 10.0.0.1
  ];

  for (const ip of blocked) {
    it(`blocks ${ip}`, () => {
      expect(isBlockedIp(ip)).toBe(true);
    });
  }

  const allowed = [
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
    // Real allocations next to the added ranges
    "2001:200::1", // APNIC, just after 2001::/23
    "2001:4860:4860::8888",
    "2003::1", // just after 2002::/16
    "2a00:1450:4001::1",
  ];

  for (const ip of allowed) {
    it(`allows public ${ip}`, () => {
      expect(isBlockedIp(ip)).toBe(false);
    });
  }
});

describe("normalizeIpAddress", () => {
  it("normalizes IPv4-mapped IPv6 to plain IPv4", () => {
    expect(normalizeIpAddress("::ffff:192.168.1.1")).toEqual({ family: "ipv4", normalized: "192.168.1.1" });
  });

  it("passes through plain IPv4", () => {
    expect(normalizeIpAddress("10.0.0.1")).toEqual({ family: "ipv4", normalized: "10.0.0.1" });
  });

  it("passes through plain IPv6", () => {
    expect(normalizeIpAddress("fe80::1")).toEqual({ family: "ipv6", normalized: "fe80::1" });
  });

  it("throws on garbage input", () => {
    expect(() => normalizeIpAddress("not-an-ip")).toThrow();
  });
});

describe("isIpInCidr / assertValidCidr / isHardBlockedIp", () => {
  it("matches IPv4 and IPv6 membership and never across families", () => {
    expect(isIpInCidr("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(isIpInCidr("11.1.2.3", "10.0.0.0/8")).toBe(false);
    expect(isIpInCidr("fd12:3456::1", "fd12:3456::/32")).toBe(true);
    expect(isIpInCidr("10.1.2.3", "fd12::/16")).toBe(false);
    expect(isIpInCidr("::ffff:10.1.2.3", "10.0.0.0/8")).toBe(true);
  });

  it("rejects malformed CIDRs", () => {
    for (const bad of ["10.0.0.0", "10.0.0.0/33", "nope/8", "::/129", "10.0.0.0/8/1"]) {
      expect(() => assertValidCidr(bad)).toThrow();
    }

    expect(() => assertValidCidr("10.0.0.0/8")).not.toThrow();
    expect(() => assertValidCidr("fd00::/8")).not.toThrow();
  });

  it("hard-blocks metadata and link-local in all encodings", () => {
    for (const ip of [
      "169.254.169.254",
      "::ffff:169.254.169.254",
      "fd00:ec2::254",
      "100.100.100.200",
      "fe80::1",
      "169.254.0.1",
    ]) {
      expect(isHardBlockedIp(ip)).toBe(true);
    }

    expect(isHardBlockedIp("10.0.0.1")).toBe(false);
  });
});
