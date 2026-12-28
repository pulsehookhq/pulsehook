import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { ENVIRONMENT_TYPES, type EnvironmentType } from "@pulsehook/core";
import { PaginationQueryDto } from "../../management/dto/management.dto";

export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

const SCOPE = /^[a-z][a-z_]{0,63}:[a-z][a-z_]{0,63}$/;

export class CreateProjectDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(SLUG, { message: "slug must be lower-case letters, digits and dashes" })
  slug?: string;
}

export class UpdateProjectDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;
}

export class CreateEnvironmentDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(SLUG, { message: "slug must be lower-case letters, digits and dashes" })
  slug?: string;

  @ApiProperty({ enum: ENVIRONMENT_TYPES })
  @IsIn(ENVIRONMENT_TYPES as unknown as string[])
  type!: EnvironmentType;
}

export class UpdateEnvironmentDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ enum: ENVIRONMENT_TYPES })
  @IsOptional()
  @IsIn(ENVIRONMENT_TYPES as unknown as string[])
  type?: EnvironmentType;
}

export class CreateApiKeyDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @Length(1, 200)
  name!: string;

  @ApiProperty({
    isArray: true,
    type: String,
    description: "Permissions the key holds (`<resource>:<action>`); the gateway's and any an edition declares",
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(64)
  @Matches(SCOPE, { each: true })
  scopes!: string[];

  @ApiPropertyOptional({ description: "Restrict the key to one project" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  projectId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 3650 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3650)
  expiresInDays?: number;
}

export class AuditQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: "Filter by one action, e.g. api_key.created" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  action?: string;
}
