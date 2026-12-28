import { Writable } from "node:stream";

export interface ClosableStream extends NodeJS.EventEmitter {
  write(chunk: string | Buffer): boolean;
  end?(): void;
  /** Bytes buffered but not yet consumed (Node streams expose this). */
  readonly writableLength?: number;
}

export interface ResilientStreamOptions {
  /** Delay before recreating a failed transport. */
  retryMs?: number;
  /** Lines are dropped (and counted) instead of buffered beyond this, so a slow destination can't grow memory unboundedly. */
  maxBufferedBytes?: number;
}

/**
 * Wraps an optional log destination (Elasticsearch) so an outage never
 * permanently disables it. pino-elasticsearch's bulk helper stops for good
 * after a failed flush, so on any `error`, dropped-document `insertError`, or
 * `close`, the inner stream is discarded and recreated after `retryMs`.
 * Lines written while disconnected, or beyond `maxBufferedBytes`, are dropped
 * from this destination only — stdout still has them — and every failure is
 * reported via `onError` (→ a metric).
 */
export class ResilientStream extends Writable {
  private inner: ClosableStream | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly retryMs: number;
  private readonly maxBufferedBytes: number;

  constructor(
    private readonly create: () => ClosableStream,
    private readonly onError: (err: Error) => void,
    opts: ResilientStreamOptions = {},
  ) {
    super();
    this.retryMs = opts.retryMs ?? 10_000;
    this.maxBufferedBytes = opts.maxBufferedBytes ?? 8 * 1024 * 1024;
    this.connect();
  }

  get connected(): boolean {
    return this.inner !== null;
  }

  private connect(): void {
    try {
      const stream = this.create();

      stream.on("error", (err: Error) => this.fail(stream, err));
      stream.on("insertError", (err: Error) => this.fail(stream, err));
      stream.on("close", () => this.fail(stream, new Error("log transport closed")));
      this.inner = stream;
    } catch (err) {
      this.fail(null, err as Error);
    }
  }

  private fail(stream: ClosableStream | null, err: Error): void {
    // Ignore late events from a transport we already discarded.
    if (stream !== null && stream !== this.inner) return;

    this.onError(err);

    if (this.inner) {
      const dead = this.inner;

      this.inner = null;

      try {
        dead.end?.();
      } catch {
        // already broken; nothing to release
      }
    }

    if (!this.retryTimer && !this.destroyed) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, this.retryMs);

      this.retryTimer.unref();
    }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.inner) {
      if ((this.inner.writableLength ?? 0) > this.maxBufferedBytes) {
        this.onError(new Error("log destination backlog exceeded; line dropped"));
      } else {
        try {
          this.inner.write(chunk);
        } catch (err) {
          this.fail(this.inner, err as Error);
        }
      }
    }

    // Never propagate transport failures to the logger (and so to requests).
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);

    this.retryTimer = null;
    this.inner?.end?.();
    this.inner = null;
    callback(error);
  }
}
