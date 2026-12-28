import { Catch, Inject, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import type { Request, Response } from "express";
import type { Logger } from "@pulsehook/observability";
import { LOGGER } from "../../tokens";
import { describeError, toHttpResponse } from "./http-error-mapping";

/**
 * Express-side error boundary. The mapping itself lives in
 * `http-error-mapping.ts` and is shared with the native-ingress adapter.
 * 5xx details go to the log keyed by requestId, never to the client.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(@Inject(LOGGER) private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { id?: string }>();
    const mapped = toHttpResponse(exception, req.id);

    if (mapped.logAsFailure) {
      this.logger.error({ requestId: req.id, err: describeError(exception) }, "request failed");
    }

    if (!res.headersSent) {
      for (const [name, value] of Object.entries(mapped.headers)) res.setHeader(name, value);

      res.status(mapped.status).json(mapped.body);
    }
  }
}
