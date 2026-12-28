import { Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { Client as PgClient } from "pg";
import {
  AccessBlockedError,
  AuthenticationError,
  baselineLimits,
  ValidationError,
  PrincipalKind,
  type FactsQuery,
  type LimitsProvider,
  type OrganizationLimits,
  type OrganizationPolicy,
  type PlatformBaseline,
  type QuotaGate,
  type QuotaHold,
  type StorageRepository,
  type Tenant,
} from "@pulsehook/core";
import { buildPlatform, platformConfigFrom } from "@pulsehook/platform";
import {
  AuthorizationService,
  CurrentPrincipal,
  MEMBERSHIP_DIRECTORY,
  PLATFORM,
  PRINCIPAL_PROFILE,
  Public,
  SESSION_AUTHENTICATOR,
  auditActor,
  type ApiPlatform,
  type Edition,
  type MembershipDirectory,
  type Principal,
  type PrincipalProfile,
  type SessionAuthenticatorPort,
} from "@pulsehook/api/extension";
import type { WorkerEdition } from "@pulsehook/worker/extension";

/**
 * A test-only extension (ADR-027): it plugs into every seam the gateway
 * offers, with no product behind it, so the open side's extension points stay
 * complete and honest. Organizations whose name starts with `capped-`,
 * `blocked-` or `quota-` get limits from its provider; `phs_sample_<user>`
 * tokens are its users, and `state.members` their roles.
 */

export const SAMPLE_PERMISSIONS = [
  { name: "reports:read", operatorRoles: ["viewer"], apiKeyScope: true },
  { name: "reports:write", allowedWhileSuspended: true },
] as const;

/** The sample's member roles and what they grant. */
const ROLES: Record<string, ReadonlySet<string>> = {
  reporter: new Set(["organization:read", "events:read", "reports:read"]),
  editor: new Set(["organization:read", "targets:write", "reports:read", "reports:write"]),
};

export const SAMPLE_QUOTA = 2;

/** The least-privileged role the sample's migrate step creates for the gateway's processes (PostgreSQL). */
export const SAMPLE_RUNTIME_ROLE = "sample_gateway";

export interface SampleState {
  /** Set by the migrate step; the API's seed checks it ran first. */
  migrated: { driver: string } | null;
  seededAfterMigrate: boolean;
  /** Set when the API's seed has finished; buildPlatform records whether it ran after (the Edition contract). */
  seeded: boolean;
  platformBuiltAfterSeed: boolean | null;
  /** `${organizationId}:${userId}` → role. */
  members: Map<string, string>;
  /** Accepted webhooks per organization, as the quota gate counts them. */
  quotaUsed: Map<string, number>;
  /** Facts the worker job has read, per organization. */
  facts: Map<string, { events: number; attempts: number }>;
  /** Control events the extension published. */
  published: string[];
  workerStarted: boolean;
}

const SAMPLE_STATE = "SAMPLE_STATE";

class SampleLimits implements LimitsProvider {
  constructor(private readonly baseline: PlatformBaseline) {}

  async limitsFor(organization: Tenant): Promise<OrganizationLimits> {
    const base = baselineLimits(this.baseline);

    if (organization.name.startsWith("capped-"))
      return {
        ...base,
        limits: { ...base.limits, "targets.max": 1 },
        features: { ...base.features, "replay.enabled": false },
      };

    if (organization.name.startsWith("blocked-"))
      return {
        ...base,
        ingestBlock: {
          reason: "sample",
          response: { code: "SAMPLE_BLOCKED", message: "Blocked by the sample extension", httpStatus: 451 },
        },
      };

    if (organization.name.startsWith("quota-")) return { ...base, extension: { quota: SAMPLE_QUOTA } };

    return base;
  }
}

class SampleQuota implements QuotaGate {
  constructor(private readonly state: SampleState) {}

  private quota(policy: OrganizationPolicy): number | null {
    const q = (policy.extension as { quota?: number } | null)?.quota;

    return typeof q === "number" ? q : null;
  }

  async precheck(policy: OrganizationPolicy): Promise<void> {
    const quota = this.quota(policy);

    if (quota !== null && (this.state.quotaUsed.get(policy.organizationId) ?? 0) >= quota)
      throw new AccessBlockedError("SAMPLE_QUOTA_EXCEEDED", "The sample quota is used up", 429);
  }

  async reserve(policy: OrganizationPolicy): Promise<QuotaHold | null> {
    if (this.quota(policy) === null) return null;

    this.state.quotaUsed.set(policy.organizationId, (this.state.quotaUsed.get(policy.organizationId) ?? 0) + 1);

    return { organizationId: policy.organizationId };
  }

  async release(hold: QuotaHold | null): Promise<void> {
    if (hold) this.state.quotaUsed.set(hold.organizationId, (this.state.quotaUsed.get(hold.organizationId) ?? 1) - 1);
  }
}

@Controller("sample")
class SampleController {
  constructor(
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(PLATFORM) private readonly platform: ApiPlatform,
    @Inject(SAMPLE_STATE) private readonly state: SampleState,
  ) {}

  @Get("organizations/:id/reports")
  async reports(@CurrentPrincipal() principal: Principal, @Param("id") id: string) {
    await this.authz.require(principal, id, "reports:read");

    return { organizationId: id, facts: this.state.facts.get(id) ?? { events: 0, attempts: 0 } };
  }

  @Post("organizations/:id/reports")
  @HttpCode(201)
  async generate(@CurrentPrincipal() principal: Principal, @Param("id") id: string) {
    await this.authz.require(principal, id, "reports:write");

    await this.platform.audit.record({
      organizationId: id,
      actor: auditActor(principal),
      action: "report.generated",
      resourceType: "report",
    });

    await this.platform.policy.invalidate(id, "report.changed");
    this.state.published.push("report.changed");

    return { generated: true };
  }

  /** A route verified over its exact bytes (`rawBodyRoutes`). */
  @Public()
  @Post("hooks")
  @HttpCode(200)
  hook(@Req() req: { body: unknown }) {
    if (!Buffer.isBuffer(req.body)) throw new ValidationError("The body was parsed, not kept raw");

    return { bytes: req.body.length };
  }
}

/** The sample's API, worker and migration step, sharing one in-memory state (the stack runs them in one process). */
export function createSampleExtension(): {
  api: Edition;
  worker: WorkerEdition;
  migrate: (databaseUrl: string, driver: "postgresql" | "mongodb") => Promise<void | { runtimeDatabaseUrl: string }>;
  state: SampleState;
} {
  const state: SampleState = {
    migrated: null,
    seededAfterMigrate: false,
    seeded: false,
    platformBuiltAfterSeed: null,
    members: new Map(),
    quotaUsed: new Map(),
    facts: new Map(),
    published: [],
    workerStarted: false,
  };

  const sessions: SessionAuthenticatorPort = {
    authenticate: async (token) => {
      const userId = /^phs_sample_([a-z0-9-]+)$/.exec(token)?.[1];

      if (!userId) throw new AuthenticationError("Invalid session");

      return {
        kind: PrincipalKind.User,
        name: userId,
        userId,
        email: `${userId}@sample.test`,
        platformAdmin: false,
        emailVerified: true,
      };
    },
  };

  const memberships: MembershipDirectory = {
    accessOf: async (organizationId, userId) => {
      const role = state.members.get(`${organizationId}:${userId}`);
      const grants = role ? ROLES[role] : undefined;

      return role && grants ? { role, grants: (p) => grants.has(p) } : null;
    },
    organizationsOf: async (userId) =>
      [...state.members.keys()].filter((k) => k.endsWith(`:${userId}`)).map((k) => k.split(":")[0]!),
  };

  const profile: PrincipalProfile = {
    describe: async (principal) =>
      principal.kind === PrincipalKind.User
        ? { kind: "user", userId: principal.userId, organizations: await memberships.organizationsOf(principal.userId) }
        : null,
  };

  const api: Edition = {
    buildPlatform: (deps) => {
      state.platformBuiltAfterSeed = state.seeded;

      return {
        ...buildPlatform({
          storage: deps.storage,
          repo: deps.repo,
          redis: deps.redis,
          config: platformConfigFrom(deps.config),
          logger: deps.logger,
          metrics: deps.metrics,
          limits: new SampleLimits(platformConfigFrom(deps.config).baseline),
        }),
        quota: new SampleQuota(state),
      };
    },
    seed: async () => {
      state.seededAfterMigrate = state.migrated !== null;
      // A real seed opens connections: yield, so a platform built without waiting for it would be seen.
      await new Promise((resolve) => setTimeout(resolve, 50));
      state.seeded = true;
    },
    controllers: [SampleController],
    providers: [
      { provide: SAMPLE_STATE, useValue: state },
      { provide: SESSION_AUTHENTICATOR, useValue: sessions },
      { provide: MEMBERSHIP_DIRECTORY, useValue: memberships },
      { provide: PRINCIPAL_PROFILE, useValue: profile },
    ],
    permissions: SAMPLE_PERMISSIONS,
    rawBodyRoutes: [{ path: "sample/hooks", limitBytes: 1024 }],
  };

  const worker: WorkerEdition = {
    create: (deps) => ({
      platform: buildPlatform({
        storage: deps.storage,
        repo: deps.repo,
        redis: deps.redis,
        config: platformConfigFrom(deps.config),
        logger: deps.logger,
        metrics: deps.metrics,
        limits: new SampleLimits(platformConfigFrom(deps.config).baseline),
      }),
      jobs: [{ name: "sample.facts", everyMs: 250, run: () => readFacts(deps.storage, state) }],
      start: async () => {
        state.workerStarted = true;
      },
      close: async () => {
        state.workerStarted = false;
      },
    }),
  };

  const migrate = async (databaseUrl: string, driver: "postgresql" | "mongodb") => {
    if (driver !== "postgresql") {
      state.migrated = { driver };

      return;
    }

    const client = new PgClient({ connectionString: databaseUrl });

    await client.connect();

    try {
      // The gateway's tables exist already; the sample's go into a schema of its own.
      await client.query("SELECT count(*) FROM tenants");
      await client.query("CREATE SCHEMA sample");
      await client.query("CREATE TABLE sample.marks (organization_id text PRIMARY KEY)");
      // The gateway's processes run as a role that may only read and write the gateway's rows: no DDL, no
      // migration history, nothing in the extension's schema.
      await client.query(`CREATE ROLE ${SAMPLE_RUNTIME_ROLE} LOGIN PASSWORD '${SAMPLE_RUNTIME_ROLE}'`);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${SAMPLE_RUNTIME_ROLE}`);

      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${SAMPLE_RUNTIME_ROLE}`,
      );

      await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${SAMPLE_RUNTIME_ROLE}`);
      await client.query(`REVOKE ALL ON public._prisma_migrations FROM ${SAMPLE_RUNTIME_ROLE}`);
    } finally {
      await client.end();
    }

    state.migrated = { driver };
    const runtime = new URL(databaseUrl);

    runtime.username = SAMPLE_RUNTIME_ROLE;
    runtime.password = SAMPLE_RUNTIME_ROLE;

    return { runtimeDatabaseUrl: runtime.toString() };
  };

  return { api, worker, migrate, state };
}

/** The facts reader: re-reads every event and attempt so far and counts them per organization. */
async function readFacts(storage: StorageRepository, state: SampleState): Promise<number> {
  const until = new Date();
  const counts = new Map<string, { events: number; attempts: number }>();
  const entry = (org: string) => counts.get(org) ?? counts.set(org, { events: 0, attempts: 0 }).get(org)!;

  for (const [list, field] of [
    [(q: FactsQuery) => storage.listEventFacts(q), "events"],
    [(q: FactsQuery) => storage.listAttemptFacts(q), "attempts"],
  ] as const) {
    let after: FactsQuery["after"] = null;

    for (;;) {
      const page: Array<{ organizationId: string; createdAt: Date; id: string }> = await list({
        after,
        until,
        limit: 100,
      });

      for (const f of page) entry(f.organizationId)[field] += 1;

      const last = page.at(-1);

      if (!last || page.length < 100) break;

      after = { createdAt: last.createdAt, id: last.id };
    }
  }

  for (const [org, c] of counts) state.facts.set(org, c);

  return counts.size;
}
