import { Controller, HttpCode, Param, Post, Query, Req, Res } from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { ValidationError, HttpStatusCode } from "@pulsehook/core";
import { Public } from "../common/auth/auth.guard";
import type { ContextRequest } from "../common/http/request-context";
import { IngestionService } from "./ingestion.service";

@ApiTags("webhooks")
@Controller("webhooks")
export class IngestionController {
  constructor(private readonly ingestion: IngestionService) {}

  @Public()
  @Post("ingest/:tenantId")
  @HttpCode(HttpStatusCode.Accepted)
  @ApiOperation({
    summary: "Ingest a webhook",
    description:
      "Public endpoint for webhook producers. Authenticated per source by the provider's signature over the raw body " +
      "(GitHub X-Hub-Signature-256, Stripe Stripe-Signature, Shopify X-Shopify-Hmac-SHA256, or X-PulseHook-Signature for " +
      "the generic provider) — NOT by admin API keys. Deduplicated by Idempotency-Key header, else provider event id, " +
      "else SHA-256 of the body, within IDEMPOTENCY_TTL_SECONDS. Delivery is asynchronous and at-least-once.",
  })
  @ApiParam({ name: "tenantId" })
  @ApiQuery({ name: "source", description: "Webhook source id (determines provider + signing secret)", required: true })
  @ApiHeader({
    name: "Idempotency-Key",
    required: false,
    description: "Optional client-supplied dedup key (max 256 chars)",
  })
  @ApiResponse({ status: 202, description: "Accepted: persisted and queued for delivery" })
  @ApiResponse({ status: 200, description: "Duplicate (already accepted) or ignored event type — do not retry" })
  @ApiResponse({ status: 401, description: "Signature verification failed" })
  @ApiResponse({ status: 404, description: "Unknown tenant or source" })
  @ApiResponse({ status: 413, description: "Payload exceeds MAX_PAYLOAD_BYTES" })
  @ApiResponse({ status: 429, description: "Tenant ingestion rate limit exceeded (see Retry-After)" })
  @ApiResponse({ status: 503, description: "Redis or database unavailable — safe to retry" })
  async ingest(
    @Param("tenantId") tenantId: string,
    @Query("source") sourceId: string | undefined,
    @Req() req: ContextRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    if (!Buffer.isBuffer(req.body)) {
      // The raw-body parser is mounted for this path only; anything else
      // means the signature can't be computed over the exact received bytes.
      throw new ValidationError("Request body is required");
    }

    const result = await this.ingestion.ingest({
      tenantId,
      sourceId,
      rawBody: req.body,
      headers: req.headers,
      requestId: req.id,
    });

    if (result.status !== "accepted") res.status(HttpStatusCode.Ok);

    return result;
  }
}
