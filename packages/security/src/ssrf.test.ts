import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { SsrfBlockedError } from "@pulsehook/core";
import {
  buildPinnedConnector,
  DnsResolutionError,
  orderCandidateAddresses,
  validateDestination,
  type DnsResolver,
} from "./ssrf";
import type { buildConnector } from "undici";

// Node's built-in `net`/`tls` module namespaces expose non-configurable
// exports, so `vi.spyOn(net, "connect")` fails with "Cannot redefine
// property". Mock the modules instead so `buildPinnedConnector`'s tests can
// observe/control the socket layer without a real network connection.
const netConnectMock = vi.hoisted(() => vi.fn());
const tlsConnectMock = vi.hoisted(() => vi.fn());

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();

  return { ...actual, connect: netConnectMock };
});

vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();

  return { ...actual, connect: tlsConnectMock };
});

const defaultPolicy = { allowHttp: false, allowPrivateNetwork: false, maxRedirects: 3 };

function fakeResolver(map: Record<string, { address: string; family: 4 | 6 }[]>): DnsResolver {
  return async (hostname) => {
    const result = map[hostname];

    if (!result) throw new Error(`no DNS entry for ${hostname}`);

    return result;
  };
}

describe("validateDestination — protocol enforcement", () => {
  it("allows https by default", async () => {
    const resolver = fakeResolver({ "api.example.com": [{ address: "93.184.216.34", family: 4 }] });
    const result = await validateDestination("https://api.example.com/webhook", defaultPolicy, resolver);

    expect(result.pinnedAddress.address).toBe("93.184.216.34");
  });

  it("rejects http by default", async () => {
    const resolver = fakeResolver({ "api.example.com": [{ address: "93.184.216.34", family: 4 }] });

    await expect(validateDestination("http://api.example.com/webhook", defaultPolicy, resolver)).rejects.toThrow(
      SsrfBlockedError,
    );
  });

  it("allows http when explicitly enabled", async () => {
    const resolver = fakeResolver({ "api.example.com": [{ address: "93.184.216.34", family: 4 }] });

    const result = await validateDestination(
      "http://api.example.com/webhook",
      { ...defaultPolicy, allowHttp: true },
      resolver,
    );

    expect(result.url.protocol).toBe("http:");
  });

  it("rejects unsupported protocols like ftp/file/gopher", async () => {
    for (const url of ["ftp://api.example.com/x", "file:///etc/passwd", "gopher://api.example.com/x"]) {
      await expect(validateDestination(url, defaultPolicy)).rejects.toThrow(SsrfBlockedError);
    }
  });
});

describe("validateDestination — literal IP targets", () => {
  const cases: Array<[string, boolean]> = [
    ["https://127.0.0.1/x", true],
    ["https://10.0.0.5/x", true],
    ["https://169.254.169.254/latest/meta-data", true],
    ["https://[::1]/x", true],
    ["https://[fd00::1]/x", true],
    ["https://8.8.8.8/x", false],
  ];

  for (const [url, shouldBlock] of cases) {
    it(`${shouldBlock ? "blocks" : "allows"} ${url}`, async () => {
      const promise = validateDestination(url, defaultPolicy);

      if (shouldBlock) {
        await expect(promise).rejects.toThrow(SsrfBlockedError);
      } else {
        await expect(promise).resolves.toBeDefined();
      }
    });
  }
});

describe("validateDestination — DNS-based resolution and rebinding defense", () => {
  it("blocks a hostname that resolves to a private address", async () => {
    const resolver = fakeResolver({ "evil.example.com": [{ address: "10.1.2.3", family: 4 }] });

    await expect(validateDestination("https://evil.example.com/x", defaultPolicy, resolver)).rejects.toThrow(
      SsrfBlockedError,
    );
  });

  it("fails closed when DNS returns a mix of public and private addresses (rebinding shape)", async () => {
    const resolver = fakeResolver({
      "mixed.example.com": [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });

    await expect(validateDestination("https://mixed.example.com/x", defaultPolicy, resolver)).rejects.toThrow(
      SsrfBlockedError,
    );
  });

  it("pins to one of the validated addresses so a later re-resolution cannot change the target", async () => {
    const resolver = fakeResolver({
      "api.example.com": [
        { address: "93.184.216.34", family: 4 },
        { address: "93.184.216.35", family: 4 },
      ],
    });

    const result = await validateDestination("https://api.example.com/x", defaultPolicy, resolver);

    expect(["93.184.216.34", "93.184.216.35"]).toContain(result.pinnedAddress.address);
    expect(result.resolvedAddresses).toHaveLength(2);
  });

  it("surfaces DNS resolution failure as a retryable DnsResolutionError, distinct from an SSRF policy block", async () => {
    const resolver: DnsResolver = async () => {
      throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" });
    };

    const promise = validateDestination("https://flaky-dns.example.com/x", defaultPolicy, resolver);

    await expect(promise).rejects.toBeInstanceOf(DnsResolutionError);

    await expect(
      validateDestination("https://flaky-dns.example.com/x", defaultPolicy, resolver),
    ).rejects.not.toBeInstanceOf(SsrfBlockedError);
  });

  it("treats an empty DNS answer as DnsResolutionError", async () => {
    await expect(
      validateDestination("https://empty.example.com/x", defaultPolicy, async () => []),
    ).rejects.toBeInstanceOf(DnsResolutionError);
  });

  it("allowPrivateNetwork escape hatch permits private addresses (dev/test only)", async () => {
    const resolver = fakeResolver({ "internal.example.com": [{ address: "10.0.0.5", family: 4 }] });

    const result = await validateDestination(
      "https://internal.example.com/x",
      { ...defaultPolicy, allowPrivateNetwork: true },
      resolver,
    );

    expect(result.pinnedAddress.address).toBe("10.0.0.5");
  });
});

describe("validateDestination — IPv4-mapped IPv6 via DNS", () => {
  it("blocks an IPv6 AAAA answer that is an IPv4-mapped private address", async () => {
    const resolver = fakeResolver({ "sneaky.example.com": [{ address: "::ffff:127.0.0.1", family: 6 }] });

    await expect(validateDestination("https://sneaky.example.com/x", defaultPolicy, resolver)).rejects.toThrow(
      SsrfBlockedError,
    );
  });
});

describe("validateDestination — operator private-network allowlist", () => {
  const allowlistPolicy = { ...defaultPolicy, privateNetworkAllowlist: ["10.20.0.0/16", "fd12:3456::/32"] };

  it("permits a private address inside an allowlisted CIDR (internal microservice delivery)", async () => {
    const resolver = fakeResolver({ "orders.internal": [{ address: "10.20.4.7", family: 4 }] });
    const result = await validateDestination("https://orders.internal/hook", allowlistPolicy, resolver);

    expect(result.pinnedAddress.address).toBe("10.20.4.7");
  });

  it("still blocks private addresses outside the allowlisted CIDRs", async () => {
    const resolver = fakeResolver({ "other.internal": [{ address: "10.30.0.1", family: 4 }] });

    await expect(validateDestination("https://other.internal/x", allowlistPolicy, resolver)).rejects.toThrow(
      SsrfBlockedError,
    );
  });

  it("still blocks loopback when only an unrelated range is allowlisted", async () => {
    await expect(validateDestination("https://127.0.0.1/x", allowlistPolicy)).rejects.toThrow(SsrfBlockedError);
  });

  it("permits allowlisted IPv6 ULA and the IPv4-mapped form of an allowlisted IPv4", async () => {
    const resolver = fakeResolver({
      v6: [{ address: "fd12:3456::10", family: 6 }],
      mapped: [{ address: "::ffff:10.20.0.9", family: 6 }],
    });

    await expect(validateDestination("https://v6/x", allowlistPolicy, resolver)).resolves.toBeDefined();
    await expect(validateDestination("https://mapped/x", allowlistPolicy, resolver)).resolves.toBeDefined();
  });

  it("never permits cloud metadata, even if the allowlist covers link-local", async () => {
    const policy = { ...defaultPolicy, privateNetworkAllowlist: ["169.254.0.0/16", "0.0.0.0/0"] };

    await expect(validateDestination("https://169.254.169.254/latest/meta-data", policy)).rejects.toThrow(
      SsrfBlockedError,
    );

    const resolver = fakeResolver({ sneaky: [{ address: "::ffff:169.254.169.254", family: 6 }] });

    await expect(validateDestination("https://sneaky/x", policy, resolver)).rejects.toThrow(SsrfBlockedError);
  });

  it("never permits cloud metadata even with the allowPrivateNetwork dev escape hatch", async () => {
    const policy = { ...defaultPolicy, allowPrivateNetwork: true };

    await expect(validateDestination("https://169.254.169.254/", policy)).rejects.toThrow(SsrfBlockedError);
    await expect(validateDestination("https://[fd00:ec2::254]/", policy)).rejects.toThrow(SsrfBlockedError);
    await expect(validateDestination("https://100.100.100.200/", policy)).rejects.toThrow(SsrfBlockedError);
  });
});

describe("validateDestination — IPv6 literal handling", () => {
  it("checks bracketed IPv6 literals as IPs without consulting DNS", async () => {
    const neverCalled: DnsResolver = async () => {
      throw new Error("resolver must not be called for IP literals");
    };

    for (const url of [
      "https://[::1]/x",
      "https://[fe80::1]/x",
      "https://[::ffff:127.0.0.1]/x",
      "https://[::ffff:169.254.169.254]/x",
    ]) {
      await expect(validateDestination(url, defaultPolicy, neverCalled)).rejects.toBeInstanceOf(SsrfBlockedError);
    }

    const ok = await validateDestination("https://[2606:4700:4700::1111]/x", defaultPolicy, neverCalled);

    expect(ok.pinnedAddress).toEqual({ address: "2606:4700:4700::1111", family: 6 });
  });
});

describe("buildPinnedConnector — default-port destinations", () => {
  function fakeSocket() {
    const socket = new EventEmitter() as EventEmitter & { destroy: () => void };

    socket.destroy = vi.fn();

    return socket;
  }

  afterEach(() => {
    netConnectMock.mockReset();
    tlsConnectMock.mockReset();
    vi.useRealTimers();
  });

  it("defaults an omitted port to 443 for https instead of passing NaN", async () => {
    const socket = fakeSocket();

    tlsConnectMock.mockReturnValue(socket);
    // undici's Options.port mirrors URL#port: "" when the destination URL
    // (e.g. "https://example.com/webhook") omits an explicit port.
    const options = { hostname: "example.com", protocol: "https:", port: "" } as buildConnector.Options;

    const connector = buildPinnedConnector("203.0.113.10", 5000);
    const callback = vi.fn();

    connector(options, callback as unknown as buildConnector.Callback);

    expect(tlsConnectMock).toHaveBeenCalledTimes(1);
    expect(tlsConnectMock.mock.calls[0]![0]).toMatchObject({ host: "203.0.113.10", port: 443 });
  });

  it("does not crash the process when connect() throws synchronously after the timeout timer is armed", async () => {
    const socket = fakeSocket();

    netConnectMock.mockImplementation(() => {
      throw new RangeError("Port should be >= 0 and < 65536. Received type number (NaN).");
    });

    const connector = buildPinnedConnector("203.0.113.10", 5000);
    const callback = vi.fn();
    const options = { hostname: "example.com", protocol: "http:", port: "" } as buildConnector.Options;

    expect(() => connector(options, callback as unknown as buildConnector.Callback)).not.toThrow();
    expect(callback).toHaveBeenCalledTimes(1);
    const [err] = callback.mock.calls[0]!;

    expect(err).toBeInstanceOf(RangeError);
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  it("does not reference an unassigned socket when the connect timeout fires (regression: TDZ crash)", async () => {
    vi.useFakeTimers();
    const emitter = fakeSocket();

    netConnectMock.mockReturnValue(emitter);

    const connector = buildPinnedConnector("203.0.113.10", 10);
    const callback = vi.fn();
    const options = { hostname: "example.com", protocol: "http:", port: "8080" } as buildConnector.Options;

    connector(options, callback as unknown as buildConnector.Callback);
    vi.advanceTimersByTime(10);

    expect(callback).toHaveBeenCalledTimes(1);
    const [err] = callback.mock.calls[0]!;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Connect timeout/);
    expect(emitter.destroy).toHaveBeenCalledTimes(1);
  });
});

describe("orderCandidateAddresses (RFC 8305 ordering)", () => {
  it("starts with the first address's family, then alternates, keeping resolver order within a family", () => {
    expect(orderCandidateAddresses(["2001:db8::1", "2001:db8::2", "192.0.2.1", "192.0.2.2"])).toEqual([
      "2001:db8::1",
      "192.0.2.1",
      "2001:db8::2",
      "192.0.2.2",
    ]);

    expect(orderCandidateAddresses(["192.0.2.1", "2001:db8::1", "192.0.2.2"])).toEqual([
      "192.0.2.1",
      "2001:db8::1",
      "192.0.2.2",
    ]);
  });

  it("drops duplicates and leaves a single-family list alone", () => {
    expect(orderCandidateAddresses(["192.0.2.1", "192.0.2.1", "192.0.2.2"])).toEqual(["192.0.2.1", "192.0.2.2"]);
    expect(orderCandidateAddresses([])).toEqual([]);
  });
});

describe("buildPinnedConnector: several validated addresses (Happy Eyeballs)", () => {
  type FakeSocket = EventEmitter & { destroy: ReturnType<typeof vi.fn> };
  const sockets = new Map<string, FakeSocket>();

  function socketFor(address: string): FakeSocket {
    const socket = new EventEmitter() as FakeSocket;

    socket.destroy = vi.fn();
    sockets.set(address, socket);

    return socket;
  }

  const httpOptions = { hostname: "hook.example.test", protocol: "http:", port: "8080" } as buildConnector.Options;

  afterEach(() => {
    sockets.clear();
    netConnectMock.mockReset();
    tlsConnectMock.mockReset();
    vi.useRealTimers();
  });

  it("dials the first address only, and never more than the validated ones", () => {
    vi.useFakeTimers();
    netConnectMock.mockImplementation(({ host }: { host: string }) => socketFor(host));
    const callback = vi.fn();

    buildPinnedConnector(["203.0.113.1", "203.0.113.2"], 5000)(httpOptions, callback as never);
    expect(netConnectMock.mock.calls.map((c) => c[0].host)).toEqual(["203.0.113.1"]);
    sockets.get("203.0.113.1")!.emit("connect");
    vi.advanceTimersByTime(1000);
    expect(netConnectMock).toHaveBeenCalledTimes(1); // the second was never needed
    expect(callback).toHaveBeenCalledWith(null, sockets.get("203.0.113.1"));
  });

  it("moves to the next address at once when an attempt fails", () => {
    vi.useFakeTimers();
    netConnectMock.mockImplementation(({ host }: { host: string }) => socketFor(host));
    const callback = vi.fn();

    buildPinnedConnector(["203.0.113.1", "203.0.113.2"], 5000)(httpOptions, callback as never);
    sockets.get("203.0.113.1")!.emit("error", new Error("ECONNREFUSED"));
    expect(netConnectMock.mock.calls.map((c) => c[0].host)).toEqual(["203.0.113.1", "203.0.113.2"]);
    sockets.get("203.0.113.2")!.emit("connect");
    expect(callback).toHaveBeenCalledWith(null, sockets.get("203.0.113.2"));
  });

  it("starts the next attempt after the stagger delay when the first one hangs, and the winner's rivals are destroyed", () => {
    vi.useFakeTimers();
    netConnectMock.mockImplementation(({ host }: { host: string }) => socketFor(host));
    const callback = vi.fn();

    buildPinnedConnector(["203.0.113.1", "203.0.113.2"], 5000, { attemptDelayMs: 250 })(httpOptions, callback as never);
    vi.advanceTimersByTime(249);
    expect(netConnectMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(netConnectMock).toHaveBeenCalledTimes(2);
    sockets.get("203.0.113.2")!.emit("connect");
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(null, sockets.get("203.0.113.2"));
    expect(sockets.get("203.0.113.1")!.destroy).toHaveBeenCalledTimes(1);
    expect(sockets.get("203.0.113.2")!.destroy).not.toHaveBeenCalled();
    // A late result from the loser changes nothing.
    sockets.get("203.0.113.1")!.emit("connect");
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("reports the last error when every address fails, and only then", () => {
    vi.useFakeTimers();
    netConnectMock.mockImplementation(({ host }: { host: string }) => socketFor(host));
    const callback = vi.fn();

    buildPinnedConnector(["203.0.113.1", "203.0.113.2"], 5000)(httpOptions, callback as never);
    sockets.get("203.0.113.1")!.emit("error", new Error("first failed"));
    expect(callback).not.toHaveBeenCalled();
    sockets.get("203.0.113.2")!.emit("error", new Error("second failed"));
    expect(callback).toHaveBeenCalledTimes(1);
    expect((callback.mock.calls[0]![0] as Error).message).toBe("second failed");
  });

  it("gives up on the whole set at the connect timeout and destroys every socket once", () => {
    vi.useFakeTimers();
    netConnectMock.mockImplementation(({ host }: { host: string }) => socketFor(host));
    const callback = vi.fn();

    buildPinnedConnector(["203.0.113.1", "203.0.113.2"], 400, { attemptDelayMs: 100 })(httpOptions, callback as never);
    vi.advanceTimersByTime(400);
    expect(callback).toHaveBeenCalledTimes(1);
    expect((callback.mock.calls[0]![0] as Error).message).toMatch(/Connect timeout after 400ms/);

    for (const s of sockets.values()) expect(s.destroy).toHaveBeenCalledTimes(1);
  });

  it("bounds the number of candidates", () => {
    vi.useFakeTimers();
    netConnectMock.mockImplementation(({ host }: { host: string }) => socketFor(host));
    const many = Array.from({ length: 10 }, (_, i) => `203.0.113.${i + 1}`);

    buildPinnedConnector(many, 60_000, { attemptDelayMs: 10 })(httpOptions, vi.fn() as never);
    vi.advanceTimersByTime(1000);
    expect(netConnectMock).toHaveBeenCalledTimes(4);
  });

  it("waits for the TLS handshake, not just the TCP connect, when it is https", () => {
    vi.useFakeTimers();
    tlsConnectMock.mockImplementation(({ host }: { host: string }) => socketFor(host));
    const callback = vi.fn();

    buildPinnedConnector(["203.0.113.1"], 5000)(
      { hostname: "hook.example.test", protocol: "https:", port: "" } as never,
      callback as never,
    );

    expect(tlsConnectMock.mock.calls[0]![0]).toMatchObject({
      host: "203.0.113.1",
      port: 443,
      servername: "hook.example.test",
    });

    sockets.get("203.0.113.1")!.emit("connect");
    expect(callback).not.toHaveBeenCalled();
    sockets.get("203.0.113.1")!.emit("secureConnect");
    expect(callback).toHaveBeenCalledWith(null, sockets.get("203.0.113.1"));
  });
});
