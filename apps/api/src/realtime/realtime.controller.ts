import { Controller, Get, HttpCode, Post, Query, Req, Res } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import type { Request, Response } from "express";
import { CurrentPrincipal, Public } from "../common/auth/auth.guard";
import type { Principal } from "../common/auth/principal";
import { RealtimeService } from "./realtime.service";
import { HttpStatusCode } from "@pulsehook/core";

const HEARTBEAT_MS = 15_000;
// Consecutive unflushed writes tolerated before a stalled client is dropped.
const MAX_UNFLUSHED_WRITES = 50;

@ApiTags("realtime")
@Controller("stream")
export class RealtimeController {
  constructor(private readonly realtime: RealtimeService) {}

  @Post("ticket")
  @HttpCode(HttpStatusCode.Created)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Exchange a bearer API key for a single-use SSE ticket" })
  async ticket(@CurrentPrincipal() principal: Principal) {
    return this.realtime.issueTicket(principal);
  }

  @Public()
  @Get()
  @ApiQuery({ name: "ticket", required: true })
  @ApiOperation({ summary: "Server-Sent Events stream of event/delivery updates for the ticket holder's tenants" })
  async stream(@Query("ticket") ticket: string | undefined, @Req() req: Request, @Res() res: Response): Promise<void> {
    // Authenticate before any stream headers are written, so a bad ticket is
    // an ordinary JSON 401 via the global exception filter.
    const principal = await this.realtime.redeemTicket(ticket);

    res.status(HttpStatusCode.Ok);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const state: { closed: boolean; heartbeat?: NodeJS.Timeout; unsubscribe?: () => void; unflushedWrites: number } = {
      closed: false,
      unflushedWrites: 0,
    };

    const cleanup = (): void => {
      if (state.closed) return;

      state.closed = true;

      if (state.heartbeat) clearInterval(state.heartbeat);

      state.unsubscribe?.();
    };

    // A slow or already-vanished client can error the socket (EPIPE/ECONNRESET)
    // before 'close' fires; without a listener, Node rethrows that as an
    // unhandled 'error' event and crashes the process.
    res.on("error", cleanup);
    req.on("close", cleanup);

    const safeWrite = (chunk: string): void => {
      if (state.closed) return;

      try {
        const flushed = res.write(chunk);

        if (flushed) {
          state.unflushedWrites = 0;
        } else if (++state.unflushedWrites > MAX_UNFLUSHED_WRITES) {
          // The client is too far behind to keep buffering for: drop it
          // instead of letting Node's internal write buffer grow unbounded.
          cleanup();
          res.end();
        }
      } catch {
        cleanup();
      }
    };

    safeWrite(`event: ready\ndata: ${JSON.stringify({ principal: principal.name })}\n\n`);

    state.unsubscribe = this.realtime.subscribe(principal, (event) => {
      safeWrite(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    });

    state.heartbeat = setInterval(() => safeWrite(": heartbeat\n\n"), HEARTBEAT_MS);
  }
}
