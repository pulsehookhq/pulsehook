import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { EventProcessingStatus, valuesOf, DeliveryOutcome, MS_PER_DAY, MS_PER_MINUTE } from "@pulsehook/core";

export const SUPPORTED_PROVIDERS = ["github", "stripe", "shopify", "generic"] as const;

export class PaginationQueryDto {
  @ApiPropertyOptional({ description: "Opaque cursor from a previous page's nextCursor" })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class CreateTenantDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;
}

export class UpdateTenantDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ enum: ["active", "suspended"] })
  @IsOptional()
  @IsIn(["active", "suspended"])
  status?: "active" | "suspended";
}

/** Project/environment filters for listings. */
export class ScopedListQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: "Only resources of this project" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  projectId?: string;

  @ApiPropertyOptional({ description: "Only resources of this environment" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  environmentId?: string;
}

export class EventListQueryDto extends ScopedListQueryDto {
  @ApiPropertyOptional({ enum: valuesOf(EventProcessingStatus) })
  @IsOptional()
  @IsIn(valuesOf(EventProcessingStatus))
  status?: EventProcessingStatus;
}

export class DeliveryLogQueryDto extends ScopedListQueryDto {
  @ApiPropertyOptional({ enum: ["failures"], description: "`failures`: every attempt that did not succeed" })
  @IsOptional()
  @IsIn(["failures"])
  result?: "failures";

  @ApiPropertyOptional({ enum: valuesOf(DeliveryOutcome) })
  @IsOptional()
  @IsIn(valuesOf(DeliveryOutcome))
  outcome?: DeliveryOutcome;

  @ApiPropertyOptional({ description: "Only attempts to this target" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  targetId?: string;
}

export class CreateSourceDto {
  @ApiPropertyOptional({ description: "Environment the source belongs to (its project is implied)" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  environmentId?: string;

  @ApiProperty({ enum: SUPPORTED_PROVIDERS })
  @IsIn(SUPPORTED_PROVIDERS as unknown as string[])
  provider!: (typeof SUPPORTED_PROVIDERS)[number];

  @ApiProperty({ maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;

  @ApiPropertyOptional({
    description:
      "Provider signing secret. If omitted, a random 256-bit secret is generated and returned ONCE in the response.",
    minLength: 16,
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @Length(16, 512)
  secret?: string;

  @ApiPropertyOptional({ type: [String], description: "If set, events of other types are acknowledged but not stored" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  allowedEventTypes?: string[];
}

export class RetryPolicyOverrideDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 25 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(25)
  maxAttempts?: number;

  @ApiPropertyOptional({ minimum: 100, maximum: 600000 })
  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(600_000)
  baseDelayMs?: number;

  @ApiPropertyOptional({ minimum: 100, maximum: MS_PER_DAY })
  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(MS_PER_DAY)
  maxDelayMs?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 1 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  jitterFactor?: number;
}

export class UpdateSourceDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ description: "false revokes the source: its webhooks are rejected from the next request" })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class CreateTargetDto {
  @ApiPropertyOptional({ description: "Environment the target belongs to; it receives only that environment's events" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  environmentId?: string;

  @ApiPropertyOptional({ minimum: 0.1, maximum: 10000, description: "Deliveries per second to this target" })
  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(10_000)
  rateLimitPerSec?: number;

  @ApiProperty({ maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;

  @ApiProperty({
    description:
      "HTTPS destination. Checked syntactically here; SSRF validation (DNS + IP policy) runs on every delivery.",
    maxLength: 2048,
  })
  @IsString()
  @MaxLength(2048)
  destinationUrl!: string;

  @ApiPropertyOptional({ minimum: 100, maximum: MS_PER_MINUTE, default: 15000 })
  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(MS_PER_MINUTE)
  timeoutMs?: number;

  @ApiPropertyOptional({ type: RetryPolicyOverrideDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RetryPolicyOverrideDto)
  retryPolicyOverride?: RetryPolicyOverrideDto;

  @ApiPropertyOptional({
    description:
      "Custom headers sent on delivery (e.g. downstream auth). Encrypted at rest; never returned by the API.",
    type: "object",
    additionalProperties: { type: "string" },
  })
  @IsOptional()
  @IsObject()
  headers?: Record<string, string>;
}

export class UpdateTargetDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ minimum: 0.1, maximum: 10000, nullable: true })
  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(10_000)
  rateLimitPerSec?: number;

  @ApiPropertyOptional({ maxLength: 2048 })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  destinationUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ minimum: 100, maximum: MS_PER_MINUTE })
  @IsOptional()
  @IsInt()
  @Min(100)
  @Max(MS_PER_MINUTE)
  timeoutMs?: number;

  @ApiPropertyOptional({ type: RetryPolicyOverrideDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RetryPolicyOverrideDto)
  retryPolicyOverride?: RetryPolicyOverrideDto;

  @ApiPropertyOptional({ type: "object", additionalProperties: { type: "string" } })
  @IsOptional()
  @IsObject()
  headers?: Record<string, string>;
}

export class ReplayDto {
  @ApiProperty({ description: "Delivery target to replay the event to (must belong to the event's tenant)" })
  @IsString()
  @Length(1, 128)
  targetId!: string;
}
