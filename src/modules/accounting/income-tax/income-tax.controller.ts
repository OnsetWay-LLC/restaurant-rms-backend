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
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  IncomeTaxBookQueryDto,
  IncomeTaxInputDto,
  ListIncomeTaxReturnsQueryDto,
  UpdateIncomeTaxSettingsDto,
  VoidIncomeTaxReturnDto,
} from './dto/income-tax.dto';
import { IncomeTaxService } from './income-tax.service';
import type { IncomeTaxSettingsView } from './income-tax.service';
import type { IncomeTaxReturnRow, IncomeTaxView } from './income-tax.types';

/*
 * The INTERNAL income tax return. Read with the trial-balance
 * permission, prepared with acc.period.update, approved / voided with
 * acc.period.approve. Not an official filing.
 */
@Controller('accounting/income-tax')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class IncomeTaxController {
  constructor(private readonly service: IncomeTaxService) {}

  @Get('settings')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  getSettings(
    @Query() query: IncomeTaxBookQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxSettingsView> {
    return this.service.getSettings(query, currentUser);
  }

  @Put('settings')
  @RequirePermission('acc.period.update', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateIncomeTaxSettingsDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxSettingsView> {
    return this.service.updateSettings(dto, currentUser);
  }

  /* the figures of a period; nothing is saved */
  @Post('calculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  calculate(
    @Body() dto: IncomeTaxInputDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    return this.service.calculate(dto, currentUser);
  }

  @Put('draft')
  @RequirePermission('acc.period.update', { scope: 'any' })
  saveDraft(
    @Body() dto: IncomeTaxInputDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    return this.service.saveDraft(dto, currentUser);
  }

  @Get('returns')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  list(
    @Query() query: ListIncomeTaxReturnsQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxReturnRow[]> {
    return this.service.list(query, currentUser);
  }

  @Get('returns/:id')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    return this.service.get(id, currentUser);
  }

  @Post('returns/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    return this.service.approve(id, currentUser);
  }

  @Post('returns/:id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'any' })
  voidReturn(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidIncomeTaxReturnDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeTaxView> {
    return this.service.voidReturn(id, dto, currentUser);
  }
}
