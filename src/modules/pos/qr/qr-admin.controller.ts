import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  BranchQueryDto,
  GenerateAllTokensDto,
  SetSectionWaitersDto,
  UpdateQrSettingsDto,
} from './dto/qr-admin.dto';
import { QrAdminService } from './qr-admin.service';
import { QrSettingsService } from './qr-settings.service';

/* F1 / F3 / F8 / F11 / F16 / F17 - managers: tokens, printable sheet, settings, section waiters. */
@Controller('pos/qr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class QrAdminController {
  constructor(
    private readonly admin: QrAdminService,
    private readonly settings: QrSettingsService,
  ) {}

  @Post('tables/:tableId/token')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  generate(
    @Param('tableId', ParseUUIDPipe) tableId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.generate(tableId, user, scope);
  }

  @Post('tables/:tableId/token/regenerate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  regenerate(
    @Param('tableId', ParseUUIDPipe) tableId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.regenerate(tableId, user, scope);
  }

  @Post('tables/:tableId/token/bind')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  bind(
    @Param('tableId', ParseUUIDPipe) tableId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.setBound(tableId, true, user, scope);
  }

  @Post('tables/:tableId/token/unbind')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  unbind(
    @Param('tableId', ParseUUIDPipe) tableId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.setBound(tableId, false, user, scope);
  }

  @Post('tokens/generate-all')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  generateAll(
    @Body() dto: GenerateAllTokensDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.generateAll(dto.branch_id, user, scope);
  }

  @Get('sheet')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  sheet(
    @Query() query: BranchQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.sheet(query.branch_id, user, scope);
  }

  @Get('settings')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  getSettings(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.getForStaff(query.branch_id, scope);
  }

  @Put('settings')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  updateSettings(
    @Query() query: BranchQueryDto,
    @Body() dto: UpdateQrSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.update(query.branch_id, dto, user.claims.sub, scope);
  }

  @Get('sections/:sectionId/waiters')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  getWaiters(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.getWaiters(sectionId, user, scope);
  }

  @Put('sections/:sectionId/waiters')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  setWaiters(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Body() dto: SetSectionWaitersDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.setWaiters(sectionId, dto.user_ids, user, scope);
  }
}
