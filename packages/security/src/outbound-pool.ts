import { Agent } from "undici";
import { buildPinnedConnector } from "./ssrf";

export interface OutboundPoolOptions {
  /** Distinct (origin, address) pools kept at once; the least recently used is closed beyond this. */
  maxPools: number;
  /** Connections kept per pool. */
  connectionsPerPool: number;
  /** A pool nobody has used for this long is closed. */
  idleMs: number;
  /** How long an idle socket is kept open (undici also honours the server's own Keep-Alive hint, if shorter). */
  keepAliveMs: number;
}

export const DEFAULT_OUTBOUND_POOL_OPTIONS: OutboundPoolOptions = {
  maxPools: 256,
  connectionsPerPool: 4,
  idleMs: 30_000,
  keepAliveMs: 4_000,
};

interface Entry {
  agent: Agent;
  lastUsed: number;
}

/**
 * Keep-alive connections for outbound deliveries, without weakening the SSRF
 * guarantees (ADR-011, ADR-012).
 *
 * Validation still happens on **every** request, before the pool is asked for
 * anything: the URL is resolved and checked against the policy, and only then
 * is a pool selected. A pool is keyed by `(origin, the set of validated
 * addresses, connect timeout)` and its connector can only dial addresses in
 * that set (falling back between them, Happy Eyeballs style), so a socket can
 * exist only to an address that was validated for that origin. If DNS later
 * answers with a different set, the key differs and a new pool (and a fresh
 * connection) is used; an address that policy now blocks never reaches the
 * pool at all.
 *
 * Bounded on purpose: at most `maxPools` pools, each with a few connections,
 * closed after `idleMs` of disuse and evicted least-recently-used first.
 */
export class OutboundConnectionPool {
  private readonly entries = new Map<string, Entry>();
  private readonly options: OutboundPoolOptions;
  private sweeper: NodeJS.Timeout | null = null;

  constructor(
    options: Partial<OutboundPoolOptions> = {},
    private readonly clock: () => number = Date.now,
  ) {
    this.options = { ...DEFAULT_OUTBOUND_POOL_OPTIONS, ...options };
  }

  /**
   * The agent for this origin and this set of validated addresses; created on first use. The key uses the sorted
   * set, so a DNS answer that merely reorders the same addresses (round-robin) reuses the same pool.
   */
  acquire(url: URL, pinnedAddresses: string | readonly string[], connectTimeoutMs: number): Agent {
    const addresses = typeof pinnedAddresses === "string" ? [pinnedAddresses] : pinnedAddresses;
    const key = `${url.protocol}//${url.host}|${[...new Set(addresses)].sort().join(",")}|${connectTimeoutMs}`;
    const now = this.clock();
    let entry = this.entries.get(key);

    if (!entry) {
      entry = {
        agent: new Agent({
          connect: buildPinnedConnector(addresses, connectTimeoutMs),
          keepAliveTimeout: this.options.keepAliveMs,
          keepAliveMaxTimeout: this.options.keepAliveMs,
          connections: this.options.connectionsPerPool,
          pipelining: 1,
        }),
        lastUsed: now,
      };

      this.entries.set(key, entry);
      this.evictOverflow();
      this.startSweeper();
    }

    entry.lastUsed = now;
    // Map iteration order is insertion order: re-insert so the front is always the least recently used.
    this.entries.delete(key);
    this.entries.set(key, entry);

    return entry.agent;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Closes pools idle for longer than `idleMs`; returns how many. Runs on a timer, and is public for tests. */
  async sweep(): Promise<number> {
    const cutoff = this.clock() - this.options.idleMs;
    const stale = [...this.entries].filter(([, e]) => e.lastUsed <= cutoff);

    for (const [key] of stale) this.entries.delete(key);

    await Promise.allSettled(stale.map(([, e]) => e.agent.close()));

    if (this.entries.size === 0) this.stopSweeper();

    return stale.length;
  }

  async close(): Promise<void> {
    this.stopSweeper();
    const all = [...this.entries.values()];

    this.entries.clear();
    await Promise.allSettled(all.map((e) => e.agent.close()));
  }

  private evictOverflow(): void {
    while (this.entries.size > this.options.maxPools) {
      const oldest = this.entries.entries().next().value as [string, Entry] | undefined;

      if (!oldest) return;

      this.entries.delete(oldest[0]);
      void oldest[1].agent.close().catch(() => undefined);
    }
  }

  private startSweeper(): void {
    if (this.sweeper) return;

    this.sweeper = setInterval(() => void this.sweep(), Math.max(1_000, Math.floor(this.options.idleMs / 2)));
    this.sweeper.unref();
  }

  private stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);

    this.sweeper = null;
  }
}
