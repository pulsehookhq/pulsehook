/**
 * What an edition may use from the API (ADR-026, ADR-027): the binary's entry
 * points, the edition contract, the injection tokens an edition provides or
 * consumes, and the helpers its routes share with the gateway's. The package
 * exports only this entry (`@pulsehook/api/extension`); everything else is
 * internal.
 */
export { createApiApp } from "./bootstrap";

export { runApi } from "./run";

export type { ApiPlatform, Edition, PlatformBuildDeps } from "./edition";

export {
  ACCESS_RULES,
  APP_CONFIG,
  ENCRYPTION,
  LOGGER,
  MEMBERSHIP_DIRECTORY,
  METRICS,
  NATIVE_INGRESS,
  PLATFORM,
  PRINCIPAL_PROFILE,
  RATE_LIMITER,
  REDIS,
  SESSION_AUTHENTICATOR,
} from "./tokens";

export {
  AuthorizationService,
  type MemberAccess,
  type MembershipDirectory,
  type OrganizationAccess,
} from "./common/auth/authorization.service";

export { CurrentPrincipal, PlatformAdmin, Public } from "./common/auth/auth.guard";

export {
  auditActor,
  extractBearer,
  isPlatformAdmin,
  type ApiKeyPrincipal,
  type OperatorPrincipal,
  type Principal,
  type UserPrincipal,
} from "./common/auth/principal";

export type { SessionAuthenticatorPort } from "./common/auth/identity.service";

export type { PrincipalProfile } from "./common/auth/me.controller";

export { requestMeta, type ContextRequest } from "./common/http/request-context";

export {
  CreateSourceDto,
  CreateTargetDto,
  DeliveryLogQueryDto,
  EventListQueryDto,
  PaginationQueryDto,
  ScopedListQueryDto,
} from "./management/dto/management.dto";

export { scope, toCursorPage } from "./management/management.controllers";

export { ManagementService } from "./management/management.service";

export {
  presentAuditLog,
  presentDeadLetter,
  presentDeliveryLog,
  presentEvent,
  presentPage,
  presentSource,
  presentTarget,
  presentTenant,
  presentTenantForPlatform,
} from "./management/presenters";

export { SLUG } from "./tenancy/dto/tenancy.dto";

export { OrganizationService, type RequestMeta } from "./tenancy/organization.service";

export type { NativeIngressService } from "./ingress/native-ingress.service";
