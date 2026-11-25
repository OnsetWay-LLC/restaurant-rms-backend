import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { CrmAuditReadService } from './common/crm-audit-read.service';
import { CrmSettingsService } from './settings/crm-settings.service';

export class CrmAuditQueryDto {
  @IsOptional() @IsUUID() customer_id?: string;
  @IsOptional() @IsString() @MaxLength(40) entity_type?: string;
  @IsOptional() @IsString() @MaxLength(60) event_type?: string;
  @IsOptional() @IsUUID() actor_user_id?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

export class CrmCustomerAuditQueryDto {
  @IsOptional() @IsString() @MaxLength(40) entity_type?: string;
  @IsOptional() @IsString() @MaxLength(60) event_type?: string;
  @IsOptional() @IsUUID() actor_user_id?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

/*
 * X1_REMAINING: the consent text the POS create-customer screen must show
 * (the cashier has no crm.settings.view), and the CRM audit trail reader.
 */
@Controller('crm/consent')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CrmConsentController {
  constructor(private readonly settings: CrmSettingsService) {}

  @Get()
  @RequirePermission('crm.consent.view', { scope: 'any' })
  async get(): Promise<{ consent_version: string; consent_text: string }> {
    const settings = await this.settings.get();

    return {
      consent_version: settings.consent_version,
      consent_text: settings.consent_text,
    };
  }
}

@Controller()
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CrmAuditController {
  constructor(private readonly audit: CrmAuditReadService) {}

  @Get('customers/:customerId/audit')
  @RequirePermission('crm.audit.view', { scope: 'any' })
  forCustomer(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: CrmCustomerAuditQueryDto,
  ) {
    return this.audit.list({ ...query, customer_id: customerId });
  }

  @Get('crm/audit')
  @RequirePermission('crm.audit.view', { scope: 'any' })
  list(@Query() query: CrmAuditQueryDto) {
    return this.audit.list(query);
  }
}
