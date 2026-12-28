import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type ScriptedResponse =
  | { status: number; body?: string; headers?: Record<string, string>; delayMs?: number }
  | { redirectTo: string; status?: 301 | 302 | 307 | 308 };

export interface ReceivedRequest {
  path: string;
  method: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  at: number;
}

/**
 * A real HTTP server standing in for a downstream consumer. Each path plays
 * a script of responses in order (the last one repeats), so tests can model
 * "fail twice then succeed", timeouts, and redirects with genuine sockets.
 */
export class DownstreamServer {
  private server: Server | null = null;
  private readonly scripts = new Map<string, ScriptedResponse[]>();
  private readonly counters = new Map<string, number>();
  readonly received: ReceivedRequest[] = [];
  /** TCP connections accepted so far, so tests can tell whether the client reuses them. */
  connectionCount = 0;
  port = 0;

  script(path: string, responses: ScriptedResponse[]): void {
    this.scripts.set(path, responses);
    this.counters.set(path, 0);
  }

  requestsTo(path: string): ReceivedRequest[] {
    return this.received.filter((r) => r.path === path);
  }

  url(path: string): string {
    return `http://127.0.0.1:${this.port}${path}`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];

      req.on("data", (c: Buffer) => chunks.push(c));

      req.on("end", () => {
        const path = (req.url ?? "/").split("?")[0]!;

        this.received.push({
          path,
          method: req.method ?? "GET",
          headers: req.headers,
          body: Buffer.concat(chunks),
          at: Date.now(),
        });

        const script = this.scripts.get(path) ?? [{ status: 404 }];
        const n = this.counters.get(path) ?? 0;

        this.counters.set(path, n + 1);
        const step = script[Math.min(n, script.length - 1)]!;

        if ("redirectTo" in step) {
          res.writeHead(step.status ?? 302, { location: step.redirectTo });
          res.end();

          return;
        }

        const reply = () => {
          if (res.destroyed) return;

          res.writeHead(step.status, { "content-type": "text/plain", ...step.headers });
          res.end(step.body ?? "");
        };

        if (step.delayMs) setTimeout(reply, step.delayMs);
        else reply();
      });
    });

    this.server.on("connection", () => {
      this.connectionCount += 1;
    });

    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    if (!this.server) return;

    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }
}
