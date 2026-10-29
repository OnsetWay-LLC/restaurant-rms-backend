import {
  Body,
  Controller,
  ForbiddenException,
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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { MAX_HR_FILE_SIZE } from '../hr/documents/hr-file-storage';
import type { UploadedHrFile } from '../hr/documents/documents.types';

import {
  CreateExemptionDto,
  CreateExemptionReasonDto,
  DecideExemptionDto,
  ListExemptionsQueryDto,
  UpdateExemptionReasonDto,
} from './dto/exemption.dto';
import { TaxExemptionsService } from './tax-exemptions.service';
import type { ExemptionView } from './tax-exemptions.service';
import type { ExemptionReason } from './tax-exemptions.repository';

const FILE_UPLOAD = FileInterceptor('file', {
  limits: { fileSize: MAX_HR_FILE_SIZE, files: 1 },
});

/*
 * TAX part T-3 — exemption reasons (setup) and invoice exemptions.
 */
@Controller('tax')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxExemptionsController {
  constructor(private readonly exemptions: TaxExemptionsService) {}

  /*
   * Active reasons for the cashier screen; ?all=true for the setup.
   */
  /*
   * The reasons list is needed by whoever requests, approves or views
   * exemptions (cashier, accountant, auditor).
   */
  @Get('exemption-reasons')
  reasons(
    @CurrentUser() user: AuthenticatedUserContext,
    @Query('all') all?: string,
  ): Promise<ExemptionReason[]> {
    const codes = [
      'tax.exemption.request',
      'tax.exemption.approve',
      'tax.exemption.view',
    ];
    const allowed = user.authorization.assignments.some((assignment) =>
      assignment.permissions.some(
        (grant) => codes.includes(grant.code) && grant.effect === 'allow',
      ),
    );

    if (!allowed) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have permission to view the exemption reasons.',
        required_permissions: codes,
      });
    }

    return this.exemptions.listReasons(all !== 'true');
  }

  @Post('exemption-reasons')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  createReason(
    @Body() dto: CreateExemptionReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ExemptionReason> {
    return this.exemptions.createReason(dto, user.claims.sub);
  }

  @Patch('exemption-reasons/:id')
  @RequirePermission('tax.config.configure', { scope: 'tenant' })
  updateReason(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateExemptionReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ExemptionReason> {
    return this.exemptions.updateReason(id, dto, user.claims.sub);
  }

  @Post('exemptions')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('tax.exemption.request', {
    scope: 'branch',
    branchSource: 'body',
    branchKey: 'branch_id',
  })
  create(
    @Body() dto: CreateExemptionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ExemptionView> {
    return this.exemptions.create(
      dto,
      user.claims.sub,
      user.authorization.assignments,
    );
  }

  @Get('exemptions')
  @RequirePermission('tax.exemption.view', { scope: 'any' })
  list(
    @Query() query: ListExemptionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    items: ExemptionView[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.exemptions.list(query, scope);
  }

  @Get('exemptions/:id')
  @RequirePermission('tax.exemption.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ExemptionView> {
    return this.exemptions.get(id, scope);
  }

  @Post('exemptions/:id/attachment')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('tax.exemption.request', { scope: 'any' })
  @UseInterceptors(FILE_UPLOAD)
  attach(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedHrFile | undefined,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ExemptionView> {
    return this.exemptions.attach(id, file, scope);
  }

  @Get('exemptions/:id/attachment')
  @RequirePermission('tax.exemption.view', { scope: 'any' })
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const file = await this.exemptions.openFile(id, scope);

    res.setHeader('Content-Type', file.mime);
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    return new StreamableFile(file.stream);
  }

  @Post('exemptions/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('tax.exemption.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ExemptionView> {
    return this.exemptions.approve(id, user.claims.sub, scope);
  }

  @Post('exemptions/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('tax.exemption.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideExemptionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ExemptionView> {
    return this.exemptions.reject(id, dto.reason, user.claims.sub, scope);
  }

  @Post('exemptions/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('tax.exemption.request', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ExemptionView> {
    return this.exemptions.cancel(id, user.claims.sub, scope);
  }
}
