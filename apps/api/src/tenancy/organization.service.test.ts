import { describe, expect, it } from "vitest";
import {
  AccessRules,
  type ControlPlaneRepository,
  type Environment,
  type PlatformServices,
  type Project,
  type StorageRepository,
} from "@pulsehook/core";
import type { AppConfig } from "@pulsehook/config";
import type { PulseHookMetrics } from "@pulsehook/observability";
import type { AuthorizationService } from "../common/auth/authorization.service";
import type { Principal } from "../common/auth/principal";
import { OrganizationService } from "./organization.service";

const project = (id: string) => ({ id, organizationId: "org1", name: id, slug: id }) as unknown as Project;

const environment = (id: string, projectId: string) =>
  ({ id, organizationId: "org1", projectId, name: id, slug: id }) as unknown as Environment;

const PROJECTS = [project("p1"), project("p2")];
const ENVIRONMENTS = [environment("e1", "p1"), environment("e2", "p2"), environment("e3", "p2")];

const repo = {
  listProjects: async () => PROJECTS,
  listEnvironments: async () => ENVIRONMENTS,
} as unknown as ControlPlaneRepository;

// The authorization decision is not under test here: it grants, and applies a key's project restriction as the real one does.
const authz = {
  require: async () => ({}),
  projectRestriction: (p: Principal) => (p.kind === "api_key" ? p.projectId : null),
} as unknown as AuthorizationService;

const service = new OrganizationService(
  {} as AppConfig,
  {} as StorageRepository,
  repo,
  {} as PlatformServices,
  {} as PulseHookMetrics,
  new AccessRules([]),
  authz,
);

const apiKey = (projectId: string | null): Principal => ({
  kind: "api_key",
  name: "key:phk_test",
  keyId: "k1",
  organizationId: "org1",
  projectId,
  scopes: ["events:read"],
});

describe("OrganizationService.listProjects", () => {
  it("shows an organization-wide key every project and environment", async () => {
    const out = await service.listProjects(apiKey(null), "org1");

    expect(out.projects.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(out.environments.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
  });

  it("shows a project-bound key only its own project and that project's environments", async () => {
    const out = await service.listProjects(apiKey("p2"), "org1");

    expect(out.projects.map((p) => p.id)).toEqual(["p2"]);
    expect(out.environments.map((e) => e.id)).toEqual(["e2", "e3"]);
  });
});
