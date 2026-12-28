import {
  SetMetadata,
  createParamDecorator,
  Inject,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { AuthenticationError, AuthorizationError, RateLimitError, PrincipalKind } from "@pulsehook/core";
import type { RedisRateLimiter } from "@pulsehook/queue";
import type { PulseHookMetrics } from "@pulsehook/observability";
import { METRICS, RATE_LIMITER } from "../../tokens";
import { IdentityService } from "./identity.service";
import { extractBearer, isPlatformAdmin, isStaff, type Principal } from "./principal";

export const PUBLIC_KEY = "pulsehook:public";

export const AUDIENCE_KEY = "pulsehook:audience";

export const VERIFIED_EMAIL_KEY = "pulsehook:verified-email";

/** Marks a route as not using bearer auth (webhook ingress, health, SSE-with-ticket, an edition's own public routes). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/** Platform administration only (ADR-019): enforced here, on the server, never by hiding a page. */
export const PlatformAdmin = () => SetMetadata(AUDIENCE_KEY, "platform");

/** PulseHook staff only: operator keys of any role, or platform-admin users (infrastructure detail customers must not see). */
export const StaffOnly = () => SetMetadata(AUDIENCE_KEY, "staff");

/**
 * Progressive onboarding: a signed-in user whose email is not yet verified may
 * use the dashboard, but not routes marked with this (API-key creation, event
 * dispatch). Only user sessions are affected; API keys and operators were
 * issued by someone who already passed this check.
 */
export const RequireVerifiedEmail = () => SetMetadata(VERIFIED_EMAIL_KEY, true);

export const CurrentPrincipal = createParamDecorator((_data: unknown, ctx: ExecutionContext): Principal => {
  const req = ctx.switchToHttp().getRequest<Request & { principal?: Principal }>();

  if (!req.principal) throw new AuthenticationError("Missing principal");

  return req.principal;
});

/**
 * Management trust boundary (spec §19, ADR-019). Deliberately separate from
 * webhook ingress, which is authenticated per source by provider signature:
 * a valid webhook signature never grants management access. Applied
 * globally, so a new route is protected unless it is explicitly @Public().
 * It authenticates and applies audience markers; organization-level
 * permissions are checked by AuthorizationService where the organization
 * is known.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly identity: IdentityService,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RedisRateLimiter,
    @Inject(METRICS) private readonly metrics: PulseHookMetrics,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];

    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    const req = context.switchToHttp().getRequest<Request & { principal?: Principal }>();
    const token = extractBearer(req.headers.authorization);

    if (!token) throw new AuthenticationError("Missing bearer token");

    const principal = await this.identity.authenticate(token);

    const decision = await this.rateLimiter.consume("admin", principal.name, { capacity: 60, refillPerSec: 20 });

    if (decision.degraded) this.metrics.rateLimiterDegraded.inc({ scope: "admin" });

    if (!decision.allowed) {
      this.metrics.rateLimitRejections.inc({ scope: "admin" });

      throw new RateLimitError("Admin API rate limit exceeded", decision.retryAfterMs);
    }

    const audience = this.reflector.getAllAndOverride<"platform" | "staff" | undefined>(AUDIENCE_KEY, targets);

    if (audience === "platform" && !isPlatformAdmin(principal)) {
      this.metrics.authorizationDenied.inc({ reason: "platform" });

      throw new AuthorizationError("Requires platform administration");
    }

    if (audience === "staff" && !isStaff(principal)) {
      this.metrics.authorizationDenied.inc({ reason: "platform" });

      throw new AuthorizationError("Requires a PulseHook operator");
    }

    if (
      principal.kind === PrincipalKind.User &&
      !principal.emailVerified &&
      this.reflector.getAllAndOverride<boolean>(VERIFIED_EMAIL_KEY, targets)
    ) {
      this.metrics.authorizationDenied.inc({ reason: "email_unverified" });

      throw new AuthorizationError("Verify your email address to use this feature");
    }

    req.principal = principal;

    return true;
  }
}
