import {
  Controller,
  Get,
  Ip,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { sendFile } from '../common/send-file';

import { ExportService } from './export.service';
import type { ExportCatalogItem } from './export.service';

/*
 * The permission differs per export (it is the view permission of the
 * list or report), so it is checked inside ExportService with the same
 * resolver PermissionGuard uses; the catalog only shows what the caller
 * may download.
 */
@Controller('exports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ExportController {
  constructor(private readonly exportService: ExportService) {}

  @Get()
  catalog(@CurrentUser() user: AuthenticatedUserContext): ExportCatalogItem[] {
    return this.exportService.catalog(user);
  }

  @Get(':key')
  async download(
    @Param('key') key: string,
    @Query() query: Record<string, string | string[] | undefined>,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.exportService.run(key, query, user, ip);

    sendFile(res, {
      filename: file.filename,
      contentType: file.contentType,
      data: file.data,
      extraHeaders: {
        'X-Export-Rows': String(file.rows),
        'X-Export-Truncated': file.truncated ? 'true' : 'false',
        ...(file.extraHeaders ?? {}),
      },
    });
  }
}
