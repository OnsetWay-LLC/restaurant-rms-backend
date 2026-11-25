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
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { sendFile } from '../system-tools/common/send-file';

import { EinArchiveService } from './archive/ein-archive.service';
import { EinDocumentsService } from './documents/ein-documents.service';
import {
  ArchiveExportQueryDto,
  ArchiveListQueryDto,
  CreateReasonDto,
  ListReasonsQueryDto,
  RunArchiveDto,
  UpdatePolicyDto,
  UpdateReasonDto,
} from './dto/einvoicing-wave.dto';
import { EinPolicyService } from './policy/ein-policy.service';
import { EinRejectionService } from './rejection/ein-rejection.service';

/* BR-EIV-05 / BR-EIV-11: retry backoff and retention are settings */
@Controller('einvoicing/policy')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinPolicyController {
  constructor(private readonly policy: EinPolicyService) {}

  @Get()
  @RequirePermission('ein.settings.view', { scope: 'any' })
  get() {
    return this.policy.get();
  }

  @Put()
  @RequirePermission('ein.settings.configure', { scope: 'any' })
  update(
    @Body() dto: UpdatePolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.policy.update(dto, user.claims.sub);
  }
}

/* FR-EIV-013: rejection reason catalog */
@Controller('einvoicing/rejection-reasons')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinRejectionController {
  constructor(private readonly rejections: EinRejectionService) {}

  @Get()
  @RequirePermission('ein.document.view', { scope: 'any' })
  list(@Query() query: ListReasonsQueryDto) {
    return this.rejections.list(query);
  }

  @Get('unmapped')
  @RequirePermission('ein.rejection_catalog.manage', { scope: 'any' })
  unmapped() {
    return this.rejections.unmapped();
  }

  @Post()
  @RequirePermission('ein.rejection_catalog.manage', { scope: 'any' })
  create(
    @Body() dto: CreateReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.rejections.create(dto, user.claims.sub);
  }

  @Patch(':id')
  @RequirePermission('ein.rejection_catalog.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.rejections.update(id, dto, user.claims.sub);
  }
}

/* FR-EIV-018: archive, retention, export (nothing is ever deleted) */
@Controller('einvoicing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EinArchiveController {
  constructor(
    private readonly archive: EinArchiveService,
    private readonly documents: EinDocumentsService,
  ) {}

  @Get('archive')
  @RequirePermission('ein.archive.view', { scope: 'any' })
  list(
    @Query() query: ArchiveListQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.archive.list(query, scope);
  }

  @Get('archive/exports')
  @RequirePermission('ein.archive.view', { scope: 'any' })
  history() {
    return this.archive.exportHistory(100);
  }

  @Get('archive/export')
  @RequirePermission('ein.archive.export', { scope: 'any' })
  async export(
    @Query() query: ArchiveExportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.archive.export(query, scope, user.claims.sub);

    sendFile(res, {
      filename: file.filename,
      contentType: file.contentType,
      data: file.data,
      extraHeaders: { 'X-Archive-Documents': String(file.count) },
    });
  }

  @Post('archive/actions/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.archive.manage', { scope: 'any' })
  async run(
    @Body() dto: RunArchiveDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return {
      archived: await this.archive.archiveDue(
        dto.limit ?? 200,
        user.claims.sub,
      ),
    };
  }

  @Post('documents/:id/actions/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ein.archive.manage', { scope: 'any' })
  async archiveOne(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    await this.documents.requireInScope(id, scope);

    return this.archive.archiveDocument(id, user.claims.sub);
  }
}
