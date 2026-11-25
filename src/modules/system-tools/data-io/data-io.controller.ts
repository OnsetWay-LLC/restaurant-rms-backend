import {
  Body,
  Controller,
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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { BackupScheduleService } from '../backup/backup-schedule.service';
import type { BackupScheduleView } from '../backup/backup-schedule.service';
import { sendFile } from '../common/send-file';
import type { UploadedImportFile } from '../import/import.types';

import {
  BackupScheduleDto,
  CreateExportJobDto,
  DataImportOptionsDto,
  DecideExportJobDto,
  EntitiesQueryDto,
  ListJobsQueryDto,
  SetEntityActiveDto,
  TemplateFormatQueryDto,
} from './data-io.dto';
import { DataIoService } from './data-io.service';
import type { DataEntityInfo, ServiceImportResult } from './data-io.service';
import type { EngineReport } from './entity-engine.service';
import { ExportJobsService } from './export-jobs.service';

const FILE_UPLOAD = FileInterceptor('file', {
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

/*
 * FR-DIO-001..008 / 013: data-entities registry, templates, validate /
 * commit (all-or-nothing, insert / skip / upsert) and export jobs with the
 * full-export controls. The old /exports and /imports routes stay.
 */
@Controller('data-io')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DataIoController {
  constructor(
    private readonly dataIo: DataIoService,
    private readonly jobs: ExportJobsService,
  ) {}

  @Get('entities')
  @RequirePermission('dio.entity.view', { scope: 'any' })
  entities(
    @Query() query: EntitiesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DataEntityInfo[]> {
    return this.dataIo.entities(user, query);
  }

  @Put('entities/:key/active')
  @RequirePermission('dio.entity.configure', { scope: 'tenant' })
  setActive(
    @Param('key') key: string,
    @Body() dto: SetEntityActiveDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<{ entity_key: string; is_active: boolean }> {
    return this.dataIo.setActive(key, dto.is_active, user, ip);
  }

  @Get('entities/:key/template')
  @RequirePermission('dio.entity.view', { scope: 'any' })
  template(
    @Param('key') key: string,
    @Query() query: TemplateFormatQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): void {
    const file = this.dataIo.template(key, query.format ?? 'xlsx', user);

    sendFile(res, {
      filename: file.filename,
      contentType: file.contentType,
      data: file.data,
    });
  }

  @Post('entities/:key/import/validate')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FILE_UPLOAD)
  validate(
    @Param('key') key: string,
    @UploadedFile() file: UploadedImportFile | undefined,
    @Body() body: DataImportOptionsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<EngineReport | ServiceImportResult> {
    return this.dataIo.import(key, 'validate', file, body, user, ip);
  }

  @Post('entities/:key/import/commit')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FILE_UPLOAD)
  commit(
    @Param('key') key: string,
    @UploadedFile() file: UploadedImportFile | undefined,
    @Body() body: DataImportOptionsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<EngineReport | ServiceImportResult> {
    return this.dataIo.import(key, 'commit', file, body, user, ip);
  }

  @Get('imports')
  @RequirePermission('dio.entity.view', { scope: 'any' })
  history(@Query() query: ListJobsQueryDto) {
    return this.dataIo.importHistory(
      query.page ?? 1,
      query.limit ?? 25,
      query.entity,
    );
  }

  /* ------------------------------ export jobs ------------------------ */

  @Post('export-jobs')
  @HttpCode(HttpStatus.ACCEPTED)
  createJob(
    @Body() dto: CreateExportJobDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ) {
    return this.jobs.create(dto, user, ip);
  }

  @Get('export-jobs')
  listJobs(
    @Query() query: ListJobsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.jobs.list(user, {
      page: query.page ?? 1,
      limit: query.limit ?? 25,
      status: query.status,
    });
  }

  @Get('export-jobs/:id')
  getJob(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.jobs.get(id, user);
  }

  @Post('export-jobs/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideExportJobDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ) {
    return this.jobs.decide(id, true, dto.note, user, ip);
  }

  @Post('export-jobs/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideExportJobDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ) {
    return this.jobs.decide(id, false, dto.note, user, ip);
  }

  @Post('export-jobs/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.jobs.cancel(id, user);
  }

  @Get('export-jobs/:id/download')
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.jobs.download(id, user, ip);

    sendFile(res, {
      filename: file.filename,
      contentType: file.contentType,
      data: file.stream,
      size: file.size,
      extraHeaders: { 'X-Export-Sha256': file.sha256 },
    });
  }
}

/* FR-DIO-009: backup every 6 / 12 / 24 hours (owner only, like the other backup routes) */
@Controller('system/backup-schedule')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BackupScheduleController {
  constructor(private readonly schedule: BackupScheduleService) {}

  @Get()
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  get(): Promise<BackupScheduleView> {
    return this.schedule.get();
  }

  @Put()
  @RequirePermission('system.backup.manage', { scope: 'tenant' })
  update(
    @Body() dto: BackupScheduleDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<BackupScheduleView> {
    return this.schedule.update(dto, user.claims.sub, ip);
  }
}
