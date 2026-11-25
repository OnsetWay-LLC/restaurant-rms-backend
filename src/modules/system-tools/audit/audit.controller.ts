import {
  Body,
  Controller,
  Get,
  Ip,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { CSV_CONTENT_TYPE, sendFile } from '../common/send-file';

import { AuditLogService } from './audit-log.service';
import type {
  AuditLogRow,
  AuditSearchResult,
  AuditSettingsRow,
} from './audit-log.service';
import {
  AuditSearchQueryDto,
  MyActivityQueryDto,
  UpdateAuditRetentionDto,
} from './audit.dto';

/*
 * Unified audit log (FR-AUD-001/011/012/014). Read only: the table is
 * append-only (trigger) and rows leave it only through the retention job.
 */
@Controller('audit')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AuditController {
  constructor(private readonly audit: AuditLogService) {}

  @Get('events')
  @RequirePermission('sec.audit.view', { scope: 'tenant' })
  search(@Query() query: AuditSearchQueryDto): Promise<AuditSearchResult> {
    return this.audit.search({
      ...query,
      page: query.page ?? 1,
      limit: query.limit ?? 50,
    });
  }

  @Get('events/export')
  @RequirePermission('sec.audit.view', { scope: 'tenant' })
  async exportEvents(
    @Query() query: AuditSearchQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.audit.exportCsv({
      ...query,
      page: 1,
      limit: 10000,
    });

    await this.audit.record({
      module: 'SYS',
      action: 'audit.export',
      entityType: 'audit_events',
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      details: { rows: file.rows, filters: query },
      ip,
    });

    sendFile(res, {
      filename: `audit-events-${new Date().toISOString().slice(0, 10)}.csv`,
      contentType: CSV_CONTENT_TYPE,
      data: file.data,
      extraHeaders: { 'X-Export-Rows': String(file.rows) },
    });
  }

  @Get('events/:id')
  @RequirePermission('sec.audit.view', { scope: 'tenant' })
  async get(@Param('id', ParseUUIDPipe) id: string): Promise<AuditLogRow> {
    const row = await this.audit.findById(id);

    if (!row) {
      throw new NotFoundException({
        code: 'AUDIT_EVENT_NOT_FOUND',
        message: 'Audit event was not found.',
      });
    }

    return row;
  }

  /* FR-AUD-014: every user can see what is recorded about themselves */
  @Get('my-activity')
  myActivity(
    @Query() query: MyActivityQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AuditSearchResult> {
    return this.audit.search({
      actor_user_id: user.claims.sub,
      from: query.from,
      to: query.to,
      page: query.page ?? 1,
      limit: query.limit ?? 50,
    });
  }

  @Get('retention-policy')
  @RequirePermission('sec.audit.view', { scope: 'tenant' })
  getRetention(): Promise<AuditSettingsRow> {
    return this.audit.getSettings();
  }

  @Put('retention-policy')
  @RequirePermission('sec.audit.configure', { scope: 'tenant' })
  async updateRetention(
    @Body() dto: UpdateAuditRetentionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<AuditSettingsRow> {
    const { before, after } = await this.audit.updateSettings(
      dto,
      user.claims.sub,
    );

    await this.audit.record({
      module: 'SYS',
      action: 'audit.settings_changed',
      entityType: 'aud_settings',
      entityId: '1',
      actorUserId: user.claims.sub,
      actorName: user.user.full_name,
      severity: 'warning',
      before: {
        retention_days: before.retention_days,
        log_sensitive_reads: before.log_sensitive_reads,
        extra_redact_keys: before.extra_redact_keys,
      },
      after: {
        retention_days: after.retention_days,
        log_sensitive_reads: after.log_sensitive_reads,
        extra_redact_keys: after.extra_redact_keys,
      },
      ip,
    });

    return after;
  }
}
