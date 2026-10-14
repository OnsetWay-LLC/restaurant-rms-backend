import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CreateAnnouncementDto,
  ListAnnouncementsQueryDto,
  UpdateNtfSettingsDto,
} from './dto/notifications-admin.dto';
import { NotificationsAnnouncementsService } from './notifications-announcements.service';
import type { AnnouncementView } from './notifications-announcements.service';
import { NotificationsJobsRepository } from './notifications-jobs.repository';
import type { JobRunRow, NtfSettings } from './notifications-jobs.repository';
import { NotificationsJobsService } from './notifications-jobs.service';

/*
 * NTF N-5 — notification settings, scheduled jobs and announcements.
 */
@Controller('notifications')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class NotificationsAdminController {
  constructor(
    private readonly jobs: NotificationsJobsService,
    private readonly jobsRepository: NotificationsJobsRepository,
    private readonly announcements: NotificationsAnnouncementsService,
  ) {}

  @Get('settings')
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  async settings(): Promise<{
    settings: NtfSettings;
    jobs: JobRunRow[];
  }> {
    return {
      settings: await this.jobsRepository.settings(),
      jobs: await this.jobs.status(),
    };
  }

  @Put('settings')
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  async updateSettings(
    @Body() dto: UpdateNtfSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ settings: NtfSettings; jobs: JobRunRow[] }> {
    const current = await this.jobsRepository.settings();
    const readDays = dto.retention_read_days ?? current.retention_read_days;
    const allDays = dto.retention_all_days ?? current.retention_all_days;

    if (allDays < readDays) {
      throw new UnprocessableEntityException({
        code: 'INVALID_RETENTION',
        message: 'retention_all_days must be at least retention_read_days.',
      });
    }

    await this.jobsRepository.updateSettings({
      ...dto,
      updated_at: new Date(),
      updated_by: user.claims.sub,
    });

    return this.settings();
  }

  @Post('jobs/:code/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ntf.settings.configure', { scope: 'tenant' })
  runJob(@Param('code') code: string): Promise<JobRunRow> {
    return this.jobs.runNow(code);
  }

  @Post('announcements')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('ntf.announcement.create', { scope: 'any' })
  createAnnouncement(
    @Body() dto: CreateAnnouncementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AnnouncementView> {
    return this.announcements.create(dto, user.claims.sub, scope);
  }

  @Get('announcements')
  @RequirePermission('ntf.announcement.create', { scope: 'any' })
  listAnnouncements(
    @Query() query: ListAnnouncementsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ items: AnnouncementView[]; page: number; limit: number }> {
    return this.announcements.list(query, user.claims.sub, scope);
  }

  @Delete('announcements/:id')
  @RequirePermission('ntf.announcement.create', { scope: 'any' })
  withdrawAnnouncement(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AnnouncementView> {
    return this.announcements.withdraw(id, user.claims.sub, scope);
  }
}
