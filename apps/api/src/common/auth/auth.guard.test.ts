import { describe, expect, it, vi } from "vitest";
import { Reflector } from "@nestjs/core";
import type { ExecutionContext } from "@nestjs/common";
import { AuthorizationError } from "@pulsehook/core";
import { AuthGuard, RequireVerifiedEmail } from "./auth.guard";
import type { Principal } from "./principal";

class Routes {
  @RequireVerifiedEmail()
  gated() {}

  open() {}
}

function run(principal: Principal, handler: () => void) {
  const denied = vi.fn();

  const guard = new AuthGuard(
    new Reflector(),
    { authenticate: async () => principal } as never,
    { consume: async () => ({ allowed: true, retryAfterMs: 0, degraded: false }) } as never,
    {
      authorizationDenied: { inc: denied },
      rateLimitRejections: { inc: vi.fn() },
      rateLimiterDegraded: { inc: vi.fn() },
    } as never,
  );

  const req = { headers: { authorization: "Bearer phs_x" } } as {
    headers: Record<string, string>;
    principal?: Principal;
  };

  const ctx = {
    getHandler: () => handler,
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;

  return { result: guard.canActivate(ctx), denied };
}

const user = (emailVerified: boolean): Principal => ({
  kind: "user",
  name: "user:u1",
  userId: "u1",
  email: "a@example.com",
  platformAdmin: false,
  emailVerified,
});

describe("AuthGuard @RequireVerifiedEmail", () => {
  it("refuses an unverified user on a marked route", async () => {
    const { result, denied } = run(user(false), Routes.prototype.gated);

    await expect(result).rejects.toBeInstanceOf(AuthorizationError);
    expect(denied).toHaveBeenCalledWith({ reason: "email_unverified" });
  });

  it("lets a verified user through a marked route", async () => {
    await expect(run(user(true), Routes.prototype.gated).result).resolves.toBe(true);
  });

  it("lets an unverified user use unmarked routes (progressive onboarding)", async () => {
    await expect(run(user(false), Routes.prototype.open).result).resolves.toBe(true);
  });

  it("does not gate API keys or operators", async () => {
    const key: Principal = {
      kind: "api_key",
      name: "key:a",
      keyId: "k",
      organizationId: "o",
      projectId: null,
      scopes: [],
    };

    await expect(run(key, Routes.prototype.gated).result).resolves.toBe(true);
  });
});
