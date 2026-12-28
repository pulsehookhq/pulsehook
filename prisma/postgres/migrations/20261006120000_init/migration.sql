-- CreateEnum
CREATE TYPE "TenantStatus" AS ENUM ('active', 'suspended', 'deleted');

-- CreateEnum
CREATE TYPE "CircuitBreakerStateDb" AS ENUM ('closed', 'open', 'half_open');

-- CreateEnum
CREATE TYPE "EventProcessingStatusDb" AS ENUM ('received', 'queued', 'delivering', 'delivered', 'failed', 'dead_lettered');

-- CreateEnum
CREATE TYPE "DeliveryOriginDb" AS ENUM ('ingest', 'replay', 'dlq_replay');

-- CreateEnum
CREATE TYPE "OutboxStatusDb" AS ENUM ('pending', 'published', 'failed');

-- CreateEnum
CREATE TYPE "DeliveryOutcomeDb" AS ENUM ('success', 'retryable_failure', 'permanent_failure', 'ssrf_blocked', 'timeout');

-- CreateEnum
CREATE TYPE "EnvironmentTypeDb" AS ENUM ('production', 'staging', 'development');

-- CreateEnum
CREATE TYPE "AuditActorTypeDb" AS ENUM ('user', 'api_key', 'operator', 'system', 'external');

-- CreateTable
CREATE TABLE "tenants" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT,
    "status" "TenantStatus" NOT NULL DEFAULT 'active',
    "status_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_sources" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT,
    "environment_id" TEXT,
    "provider" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "allowed_event_types" TEXT[],
    "secret_ciphertext" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_targets" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT,
    "environment_id" TEXT,
    "name" TEXT NOT NULL,
    "destination_url" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "timeout_ms" INTEGER NOT NULL DEFAULT 15000,
    "rate_limit_per_sec" DOUBLE PRECISION,
    "retry_policy_override" JSONB,
    "headers_ciphertext" JSONB,
    "circuit_breaker_state" "CircuitBreakerStateDb",
    "circuit_breaker_updated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "delivery_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "events" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT,
    "environment_id" TEXT,
    "webhook_source_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "external_event_id" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "payload_ciphertext" JSONB NOT NULL,
    "payload_metadata" JSONB NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "status" "EventProcessingStatusDb" NOT NULL DEFAULT 'received',
    "received_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_records" (
    "id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "origin" "DeliveryOriginDb" NOT NULL DEFAULT 'ingest',
    "status" "OutboxStatusDb" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),

    CONSTRAINT "outbox_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_attempts" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT,
    "event_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "http_status" INTEGER,
    "outcome" "DeliveryOutcomeDb" NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "error_category" TEXT,
    "error_code" TEXT,
    "response_headers" JSONB,
    "response_body" TEXT,
    "is_replay" BOOLEAN NOT NULL DEFAULT false,
    "outbox_record_id" TEXT,
    "request_bytes" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dead_letter_events" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "attempt_count" INTEGER NOT NULL,
    "last_error_category" TEXT,
    "last_attempt_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dead_letter_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "projects" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "environments" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "type" "EnvironmentTypeDb" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "environments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT,
    "name" TEXT NOT NULL,
    "key_prefix" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "scopes" TEXT[],
    "created_by_user_id" TEXT,
    "last_used_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT,
    "actor_type" "AuditActorTypeDb" NOT NULL,
    "actor_id" TEXT,
    "actor_label" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT,
    "ip_address" TEXT,
    "request_id" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "replay_records" (
    "id" TEXT NOT NULL,
    "original_event_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "initiated_by" TEXT NOT NULL,
    "created_outbox_record_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "replay_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tenants_slug_key" ON "tenants"("slug");

-- CreateIndex
CREATE INDEX "tenants_created_at_idx" ON "tenants"("created_at");

-- CreateIndex
CREATE INDEX "webhook_sources_tenant_id_idx" ON "webhook_sources"("tenant_id");

-- CreateIndex
CREATE INDEX "webhook_sources_tenant_id_environment_id_idx" ON "webhook_sources"("tenant_id", "environment_id");

-- CreateIndex
CREATE INDEX "webhook_sources_tenant_id_created_at_idx" ON "webhook_sources"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "delivery_targets_tenant_id_idx" ON "delivery_targets"("tenant_id");

-- CreateIndex
CREATE INDEX "delivery_targets_tenant_id_active_idx" ON "delivery_targets"("tenant_id", "active");

-- CreateIndex
CREATE INDEX "delivery_targets_tenant_id_environment_id_active_idx" ON "delivery_targets"("tenant_id", "environment_id", "active");

-- CreateIndex
CREATE INDEX "delivery_targets_tenant_id_created_at_idx" ON "delivery_targets"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "events_tenant_id_created_at_idx" ON "events"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "events_tenant_id_status_idx" ON "events"("tenant_id", "status");

-- CreateIndex
CREATE INDEX "events_tenant_id_environment_id_created_at_idx" ON "events"("tenant_id", "environment_id", "created_at");

-- CreateIndex
CREATE INDEX "events_created_at_id_idx" ON "events"("created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "events_tenant_id_idempotency_key_key" ON "events"("tenant_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "outbox_records_status_created_at_idx" ON "outbox_records"("status", "created_at");

-- CreateIndex
CREATE INDEX "outbox_records_event_id_idx" ON "outbox_records"("event_id");

-- CreateIndex
CREATE INDEX "delivery_attempts_event_id_created_at_idx" ON "delivery_attempts"("event_id", "created_at");

-- CreateIndex
CREATE INDEX "delivery_attempts_event_id_target_id_idx" ON "delivery_attempts"("event_id", "target_id");

-- CreateIndex
CREATE INDEX "delivery_attempts_tenant_id_created_at_idx" ON "delivery_attempts"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "delivery_attempts_created_at_id_idx" ON "delivery_attempts"("created_at", "id");

-- CreateIndex
CREATE INDEX "dead_letter_events_tenant_id_created_at_idx" ON "dead_letter_events"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "projects_organization_id_slug_key" ON "projects"("organization_id", "slug");

-- CreateIndex
CREATE INDEX "environments_organization_id_idx" ON "environments"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "environments_project_id_slug_key" ON "environments"("project_id", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_key_prefix_key" ON "api_keys"("key_prefix");

-- CreateIndex
CREATE INDEX "api_keys_organization_id_created_at_idx" ON "api_keys"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_organization_id_created_at_idx" ON "audit_logs"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs"("action", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- CreateIndex
CREATE INDEX "replay_records_original_event_id_idx" ON "replay_records"("original_event_id");

-- AddForeignKey
ALTER TABLE "webhook_sources" ADD CONSTRAINT "webhook_sources_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_targets" ADD CONSTRAINT "delivery_targets_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "events" ADD CONSTRAINT "events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "events" ADD CONSTRAINT "events_webhook_source_id_fkey" FOREIGN KEY ("webhook_source_id") REFERENCES "webhook_sources"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_records" ADD CONSTRAINT "outbox_records_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_records" ADD CONSTRAINT "outbox_records_target_id_fkey" FOREIGN KEY ("target_id") REFERENCES "delivery_targets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_target_id_fkey" FOREIGN KEY ("target_id") REFERENCES "delivery_targets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dead_letter_events" ADD CONSTRAINT "dead_letter_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dead_letter_events" ADD CONSTRAINT "dead_letter_events_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dead_letter_events" ADD CONSTRAINT "dead_letter_events_target_id_fkey" FOREIGN KEY ("target_id") REFERENCES "delivery_targets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "environments" ADD CONSTRAINT "environments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
