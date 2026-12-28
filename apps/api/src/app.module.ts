import { Module, type DynamicModule } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import type { AppConfig } from "@pulsehook/config";
import { AccessRules } from "@pulsehook/core";
import { AuthGuard } from "./common/auth/auth.guard";
import { AuthorizationService } from "./common/auth/authorization.service";
import { IdentityService } from "./common/auth/identity.service";
import { MeController } from "./common/auth/me.controller";
import { GlobalExceptionFilter } from "./common/http/exception.filter";
import { HealthController } from "./health/health.controller";
import { InfrastructureModule, type InfrastructureOverrides } from "./infrastructure/infrastructure.module";
import { IngestionController } from "./ingestion/ingestion.controller";
import { IngestionService } from "./ingestion/ingestion.service";
import { NativeIngressService } from "./ingress/native-ingress.service";
import {
  DeadLetterController,
  EventsController,
  SourcesController,
  TargetsController,
  TenantsController,
} from "./management/management.controllers";
import { ManagementService } from "./management/management.service";
import { RealtimeController } from "./realtime/realtime.controller";
import { RealtimeService } from "./realtime/realtime.service";
import { ACCESS_RULES, NATIVE_INGRESS } from "./tokens";
import { ProjectsController } from "./tenancy/projects.controller";
import { OrganizationService } from "./tenancy/organization.service";

@Module({})
export class AppModule {
  static forRoot(config: AppConfig, overrides: InfrastructureOverrides = {}): DynamicModule {
    const edition = overrides.edition ?? null;

    return {
      module: AppModule,
      imports: [InfrastructureModule.forRoot(config, overrides)],
      controllers: [
        HealthController,
        MeController,
        // One production ingest path (ADR-002): with the native ingress the
        // Express route is not mounted at all, so nothing can bypass the
        // C++ framing/limits by talking to the management port.
        ...(config.ingress.mode === "native" ? [] : [IngestionController]),
        TenantsController,
        SourcesController,
        TargetsController,
        EventsController,
        DeadLetterController,
        RealtimeController,
        ProjectsController,
        ...(edition?.controllers ?? []),
      ],
      providers: [
        IngestionService,
        NativeIngressService,
        { provide: NATIVE_INGRESS, useExisting: NativeIngressService },
        ManagementService,
        RealtimeService,
        IdentityService,
        AuthorizationService,
        OrganizationService,
        { provide: ACCESS_RULES, useValue: new AccessRules(edition?.permissions ?? []) },
        // Global guard: every route requires a bearer token unless it is
        // explicitly marked @Public() (webhook ingress, health, SSE-with-ticket,
        // and an edition's own public routes).
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
        ...(edition?.providers ?? []),
      ],
    };
  }
}
