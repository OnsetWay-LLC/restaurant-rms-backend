import { createReadStream } from 'node:fs';

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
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
import { SysAuditService } from '../audit/sys-audit.service';
import type { SysAuditRow } from '../audit/sys-audit.service';
import { sendFile } from '../common/send-file';
import {
  AuditEventsQueryDto,
  CreateBackupDto,
  CreateRestoreRequestDto,
  DecideRestoreRequestDto,
  ListBackupsQueryDto,
  ListRestoreRequestsQueryDto,
  RestoreBackupDto,
  UpdateBackupSettingsDto,
} from '../dto/system-tools.dto';

import { BackupService } from './backup.service';
import { RestoreApprovalService } from './restore-approval.service';
import type { RestoreRequestRow } from './restore-approval.service';
import type {
  BackupSettingsRow,
  BackupView,
  RestoreResult,
} from './backup.types';

/* owner only: system.backup.manage is granted to OWNER alone (seed 068) */
@Controller('system')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BackupController {
  constructor(
    private readonly backups: BackupService,
    private readonly audit: SysAuditService,
    private readonly restoreRequests: RestoreApprovalService,
  ) {}

  @Post('backups')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  create(
    @Body() dto: CreateBackupDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<BackupView> {
    return this.backups.create(dto, user.claims.sub, ip);
  }

  @Get('backups')
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  list(@Query() query: ListBackupsQueryDto) {
    return this.backups.list(query);
  }

  @Get('backups/:id')
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<BackupView> {
    return this.backups.get(id);
  }

  @Get('backups/:id/download')
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.backups.openDownload(id, user.claims.sub, ip);

    sendFile(res, {
      filename: file.filename,
      contentType: 'application/octet-stream',
      data: createReadStream(file.path),
      size: file.size,
      extraHeaders: file.sha256 ? { 'X-Backup-Sha256': file.sha256 } : {},
    });
  }

  @Delete('backups/:id')
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<{ deleted: true }> {
    return this.backups.remove(id, user.claims.sub, ip);
  }

  @Post('backups/:id/actions/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  restore(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RestoreBackupDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<RestoreResult> {
    return this.backups.restore(id, dto, user, ip);
  }

  /* ---- W5: second-person approval of a restore (FR-DIO-011) ---- */

  @Post('backups/:id/restore-requests')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  createRestoreRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateRestoreRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<RestoreRequestRow> {
    return this.restoreRequests.create(id, dto.reason, user.claims.sub, ip);
  }

  @Get('restore-requests')
  @RequirePermission('system.restore.approve', { scope: 'tenant' })
  listRestoreRequests(
    @Query() query: ListRestoreRequestsQueryDto,
  ): Promise<RestoreRequestRow[]> {
    return this.restoreRequests.list(query.status);
  }

  @Get('restore-requests/:rid')
  @RequirePermission('system.restore.approve', { scope: 'tenant' })
  getRestoreRequest(
    @Param('rid', ParseUUIDPipe) rid: string,
  ): Promise<RestoreRequestRow> {
    return this.restoreRequests.get(rid);
  }

  @Post('restore-requests/:rid/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('system.restore.approve', { scope: 'tenant' })
  approveRestoreRequest(
    @Param('rid', ParseUUIDPipe) rid: string,
    @Body() dto: DecideRestoreRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<RestoreRequestRow> {
    return this.restoreRequests.decide(
      rid,
      'approved',
      dto.note ?? null,
      user.claims.sub,
      ip,
    );
  }

  @Post('restore-requests/:rid/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('system.restore.approve', { scope: 'tenant' })
  rejectRestoreRequest(
    @Param('rid', ParseUUIDPipe) rid: string,
    @Body() dto: DecideRestoreRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<RestoreRequestRow> {
    return this.restoreRequests.decide(
      rid,
      'rejected',
      dto.note ?? null,
      user.claims.sub,
      ip,
    );
  }

  @Post('restore-requests/:rid/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  cancelRestoreRequest(
    @Param('rid', ParseUUIDPipe) rid: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<RestoreRequestRow> {
    return this.restoreRequests.cancel(rid, user.claims.sub, ip);
  }

  @Get('backup-settings')
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  getSettings(): Promise<BackupSettingsRow> {
    return this.backups.getSettings();
  }

  @Put('backup-settings')
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  updateSettings(
    @Body() dto: UpdateBackupSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<BackupSettingsRow> {
    return this.backups.updateSettings(dto, user.claims.sub, ip);
  }

  @Get('audit-events')
  @RequirePermission('system.audit.view', { scope: 'tenant' })
  auditEvents(@Query() query: AuditEventsQueryDto): Promise<{
    items: SysAuditRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.audit.list({
      action: query.action,
      actor_user_id: query.actor_user_id,
      from: query.from,
      to: query.to,
      page: query.page ?? 1,
      limit: query.limit ?? 50,
    });
  }
}
