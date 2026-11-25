import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Post,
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
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { sendFile } from '../common/send-file';

import { ImportOptionsDto, TemplateQueryDto } from './import.dto';
import { ImportService } from './import.service';
import type { ImportCatalogItem } from './import.service';
import type {
  ImportCommitReport,
  ImportReport,
  UploadedImportFile,
} from './import.types';

/* memory storage (multer default); the service checks rows and format */
const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
const FILE_UPLOAD = FileInterceptor('file', {
  limits: { fileSize: IMPORT_MAX_BYTES, files: 1 },
});

/*
 * The permission is the create permission of the target and differs per
 * key, so ImportService checks it (tenant or any scope, like the create
 * route of the module).
 */
@Controller('imports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ImportController {
  constructor(private readonly importService: ImportService) {}

  @Get()
  catalog(@CurrentUser() user: AuthenticatedUserContext): ImportCatalogItem[] {
    return this.importService.catalog(user);
  }

  @Get(':key/template')
  template(
    @Param('key') key: string,
    @Query() query: TemplateQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): void {
    const file = this.importService.template(key, query.format ?? 'xlsx', user);

    sendFile(res, {
      filename: file.filename,
      contentType: file.contentType,
      data: file.data,
    });
  }

  @Post(':key/actions/validate')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FILE_UPLOAD)
  validate(
    @Param('key') key: string,
    @UploadedFile() file: UploadedImportFile | undefined,
    @Body() body: ImportOptionsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<ImportReport> {
    return this.importService.validate(key, file, body.sheet, user, ip);
  }

  @Post(':key/actions/commit')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FILE_UPLOAD)
  commit(
    @Param('key') key: string,
    @UploadedFile() file: UploadedImportFile | undefined,
    @Body() body: ImportOptionsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Ip() ip: string,
  ): Promise<ImportCommitReport> {
    return this.importService.commit(
      key,
      file,
      body.sheet,
      body.skip_invalid === true,
      user,
      ip,
    );
  }
}
