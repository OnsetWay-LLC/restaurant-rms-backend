import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import {
  CSV_CONTENT_TYPE,
  XLSX_CONTENT_TYPE,
  sendFile,
} from '../system-tools/common/send-file';

import {
  CreateFieldPermissionDto,
  CreateSodRuleDto,
  ListFieldPermissionsQueryDto,
  RoleMatrixQueryDto,
  SodViolationsQueryDto,
  UpdateFieldPermissionDto,
  UpdateSodRuleDto,
} from './dto/security-advanced.dto';
import { FieldSecurityService } from './field-security.service';
import type { FieldPermissionRow } from './field-security.service';
import { RoleMatrixService } from './role-matrix.service';
import type { RoleMatrix } from './role-matrix.service';
import { SodService } from './sod.service';
import type { SodConflict, SodRuleRow, SodViolationRow } from './sod.service';

/*
 * W5 security extras: field level security (FR-SEC-024/018), segregation of
 * duties (FR-SEC-027) and the role-permission matrix export (FR-SEC-029).
 * Writes are audited automatically (the /security prefix is wired into the
 * unified audit log).
 */
@Controller('security')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SecurityAdvancedController {
  constructor(
    private readonly fields: FieldSecurityService,
    private readonly sod: SodService,
    private readonly matrix: RoleMatrixService,
  ) {}

  /* ------------------------ field permissions ------------------------ */

  @Get('field-permissions/resources')
  @RequirePermission('sec.permission.view', { scope: 'tenant' })
  fieldResources(): ReturnType<FieldSecurityService['resources']> {
    return this.fields.resources();
  }

  @Get('field-permissions')
  @RequirePermission('sec.permission.view', { scope: 'tenant' })
  listFieldPermissions(
    @Query() query: ListFieldPermissionsQueryDto,
  ): Promise<FieldPermissionRow[]> {
    return this.fields.list(query);
  }

  @Post('field-permissions')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('sec.field_permission.configure', { scope: 'tenant' })
  createFieldPermission(
    @Body() dto: CreateFieldPermissionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FieldPermissionRow> {
    return this.fields.create(dto, user.claims.sub);
  }

  @Patch('field-permissions/:id')
  @RequirePermission('sec.field_permission.configure', { scope: 'tenant' })
  updateFieldPermission(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateFieldPermissionDto,
  ): Promise<FieldPermissionRow> {
    return this.fields.update(id, dto);
  }

  @Delete('field-permissions/:id')
  @RequirePermission('sec.field_permission.configure', { scope: 'tenant' })
  deleteFieldPermission(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ deleted: true }> {
    return this.fields.remove(id);
  }

  /* --------------------- segregation of duties ----------------------- */

  @Get('sod-actions')
  @RequirePermission('sec.permission.view', { scope: 'tenant' })
  sodActions(): ReturnType<SodService['actions']> {
    return this.sod.actions();
  }

  @Get('sod-rules')
  @RequirePermission('sec.permission.view', { scope: 'tenant' })
  listSodRules(): Promise<SodRuleRow[]> {
    return this.sod.list();
  }

  @Post('sod-rules')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('sec.sod_rule.configure', { scope: 'tenant' })
  createSodRule(
    @Body() dto: CreateSodRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SodRuleRow> {
    return this.sod.create(dto, user.claims.sub);
  }

  @Patch('sod-rules/:id')
  @RequirePermission('sec.sod_rule.configure', { scope: 'tenant' })
  updateSodRule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSodRuleDto,
  ): Promise<SodRuleRow> {
    return this.sod.update(id, dto);
  }

  @Delete('sod-rules/:id')
  @RequirePermission('sec.sod_rule.configure', { scope: 'tenant' })
  deleteSodRule(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ deleted: true }> {
    return this.sod.remove(id);
  }

  @Get('sod-violations')
  @RequirePermission('sec.audit.view', { scope: 'tenant' })
  sodViolations(@Query() query: SodViolationsQueryDto): Promise<{
    items: SodViolationRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.sod.violations({
      ...query,
      page: query.page ?? 1,
      limit: query.limit ?? 50,
    });
  }

  /* users who today hold both permissions of an active permission_pair rule */
  @Get('sod-conflicts')
  @RequirePermission('sec.audit.view', { scope: 'tenant' })
  sodConflicts(): Promise<SodConflict[]> {
    return this.sod.scanConflicts();
  }

  /* ------------------------- role matrix ----------------------------- */

  @Get('role-matrix')
  @RequirePermission('sec.permission.view', { scope: 'tenant' })
  async roleMatrix(
    @Query() query: RoleMatrixQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const data: RoleMatrix = await this.matrix.build();
    const format = query.format ?? 'json';

    if (format === 'json') {
      res.json(data);

      return;
    }

    const day = new Date().toISOString().slice(0, 10);

    if (format === 'csv') {
      sendFile(res, {
        filename: `role-matrix-${day}.csv`,
        contentType: CSV_CONTENT_TYPE,
        data: this.matrix.csv(data),
      });
    } else {
      sendFile(res, {
        filename: `role-matrix-${day}.xlsx`,
        contentType: XLSX_CONTENT_TYPE,
        data: this.matrix.xlsx(data),
      });
    }
  }
}
