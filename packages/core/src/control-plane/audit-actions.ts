import { type ValueOf } from "../const-enum";

/**
 * Audit log action names the gateway writes, `<subject>.<what happened>`. The audit log is append-only, so a value
 * here is a stable contract: add new ones, never rename. The set is open: an extension writes its own names through
 * the same `AuditSink`, and the log stores any string.
 */
export const AuditAction = {
  ApiKeyCreated: "api_key.created",
  ApiKeyRevoked: "api_key.revoked",
  DlqReplayTriggered: "dlq.replay_triggered",
  EnvironmentCreated: "environment.created",
  EnvironmentDeleted: "environment.deleted",
  EnvironmentUpdated: "environment.updated",
  EventPayloadViewed: "event.payload_viewed",
  OrganizationCreated: "organization.created",
  OrganizationReactivated: "organization.reactivated",
  OrganizationSuspended: "organization.suspended",
  OrganizationUpdated: "organization.updated",
  ProjectCreated: "project.created",
  ProjectDeleted: "project.deleted",
  ProjectUpdated: "project.updated",
  ReplayTriggered: "replay.triggered",
  SourceCreated: "source.created",
  SourceReactivated: "source.reactivated",
  SourceRevoked: "source.revoked",
  SourceUpdated: "source.updated",
  TargetCreated: "target.created",
  TargetCredentialsChanged: "target.credentials_changed",
  TargetDeleted: "target.deleted",
  TargetUpdated: "target.updated",
  TargetUrlChanged: "target.url_changed",
} as const;

export type AuditAction = ValueOf<typeof AuditAction>;
