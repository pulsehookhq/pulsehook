import { Controller, Get, Inject, Optional } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PrincipalKind } from "@pulsehook/core";
import { PRINCIPAL_PROFILE } from "../../tokens";
import { CurrentPrincipal } from "./auth.guard";
import { AuthorizationService } from "./authorization.service";
import type { Principal } from "./principal";

/** Describes principals this build does not know about (an edition's user accounts); null for the rest. */
export interface PrincipalProfile {
  describe(principal: Principal): Promise<object | null>;
}

@ApiTags("auth")
@ApiBearerAuth()
@Controller()
export class MeController {
  constructor(
    private readonly authz: AuthorizationService,
    @Optional() @Inject(PRINCIPAL_PROFILE) private readonly profile: PrincipalProfile | null = null,
  ) {}

  @Get("me")
  @ApiOperation({ summary: "The caller and the organizations it can open" })
  async me(@CurrentPrincipal() principal: Principal) {
    const described = await this.profile?.describe(principal);

    if (described) return described;

    if (principal.kind === PrincipalKind.ApiKey) {
      return {
        kind: PrincipalKind.ApiKey,
        organizationId: principal.organizationId,
        projectId: principal.projectId,
        scopes: principal.scopes,
      };
    }

    return {
      kind: principal.kind,
      name: principal.name,
      ...(principal.kind === PrincipalKind.Operator ? { role: principal.role } : {}),
      organizations: await this.authz.visibleOrganizationIds(principal),
    };
  }
}
