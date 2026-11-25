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
import { sendFile } from '../common/send-file';

import {
  CreateBranchExportDto,
  DownloadBranchExportQueryDto,
  ListBranchExportsQueryDto,
} from './branch-export.dto';
import { BranchExportService } from './branch-export.service';
import type { PublicBranchExport } from './branch-export.service';

/* head office only: sys.branch_export.run is a tenant-scope permission (seed 104) */
@Controller('system/branch-exports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BranchExportController {
  constructor(private readonly exports: BranchExportService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission('sys.branch_export.run', { scope: 'tenant' })
  create(
    @Body() dto: CreateBranchExportDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<PublicBranchExport> {
    return this.exports.create(dto, user, ip);
  }

  @Get()
  @RequirePermission('sys.branch_export.run', { scope: 'tenant' })
  list(@Query() query: ListBranchExportsQueryDto) {
    return this.exports.list(query);
  }

  @Get(':id')
  @RequirePermission('sys.branch_export.run', { scope: 'tenant' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<PublicBranchExport> {
    return this.exports.get(id);
  }

  @Get(':id/download')
  @RequirePermission('sys.branch_export.run', { scope: 'tenant' })
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DownloadBranchExportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.exports.download(id, query.format, user, ip);

    sendFile(res, {
      filename: file.filename,
      contentType: file.contentType,
      data: file.stream,
      size: file.size,
      extraHeaders: { 'X-Content-SHA256': file.sha256 },
    });
  }
}
