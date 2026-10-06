import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateDocumentDto } from './dto/create-document.dto';
import { ExpiringDocumentsQueryDto } from './dto/expiring-documents-query.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';

import { DocumentsService } from './documents.service';
import type { UploadedHrFile } from './documents.types';
import { MAX_HR_FILE_SIZE } from './hr-file-storage';

/*
 * Memory storage; the service checks type + size and writes the file.
 * Multer refuses bigger bodies early (413).
 */
const FILE_UPLOAD = FileInterceptor('file', {
  limits: { fileSize: MAX_HR_FILE_SIZE, files: 1 },
});

/*
 * FR-HRM-002 — employee documents.
 */
@Controller('hr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Post('employees/:id/documents')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('hr.employee_document.create', { scope: 'any' })
  @UseInterceptors(FILE_UPLOAD)
  createDocument(
    @Param('id', ParseUUIDPipe)
    employeeId: string,

    @Body()
    dto: CreateDocumentDto,

    @UploadedFile()
    file: UploadedHrFile | undefined,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.documentsService.createDocument(
      employeeId,
      dto,
      file,
      currentUser.claims.sub,
      scope,
    );
  }

  @Get('employees/:id/documents')
  @RequirePermission('hr.employee_document.view', { scope: 'any' })
  getEmployeeDocuments(
    @Param('id', ParseUUIDPipe)
    employeeId: string,

    @Query()
    query: ListDocumentsQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.documentsService.getEmployeeDocuments(
      employeeId,
      query.include_archived ?? false,
      scope,
    );
  }

  /*
   * Declared before documents/:id so "expiring" is not read as an id.
   */
  @Get('documents/expiring')
  @RequirePermission('hr.employee_document.view', { scope: 'any' })
  getExpiring(
    @Query()
    query: ExpiringDocumentsQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.documentsService.getExpiring(query, scope);
  }

  @Get('documents/:id')
  @RequirePermission('hr.employee_document.view', { scope: 'any' })
  getDocument(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.documentsService.getDocument(id, scope);
  }

  /*
   * Download / preview with the Authorization header (no public URL).
   */
  @Get('documents/:id/file')
  @RequirePermission('hr.employee_document.view', { scope: 'any' })
  async downloadFile(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentDataScope()
    scope: DataScope,

    @Res({ passthrough: true })
    res: Response,
  ): Promise<StreamableFile> {
    const file = await this.documentsService.openFile(id, scope);

    res.setHeader('Content-Type', file.mime);
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    return new StreamableFile(file.stream);
  }

  @Patch('documents/:id')
  @RequirePermission('hr.employee_document.update', { scope: 'any' })
  updateDocument(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: UpdateDocumentDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.documentsService.updateDocument(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post('documents/:id/file')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.employee_document.update', { scope: 'any' })
  @UseInterceptors(FILE_UPLOAD)
  replaceFile(
    @Param('id', ParseUUIDPipe)
    id: string,

    @UploadedFile()
    file: UploadedHrFile | undefined,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.documentsService.replaceFile(
      id,
      file,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post('documents/:id/actions/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.employee_document.update', { scope: 'any' })
  archiveDocument(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.documentsService.archiveDocument(
      id,
      currentUser.claims.sub,
      scope,
    );
  }
}
