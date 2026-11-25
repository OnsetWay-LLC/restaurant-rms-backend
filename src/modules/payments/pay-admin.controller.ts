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
  Put,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { PciGuard } from './common/pci-guard';
import { PayConfigService } from './config/pay-config.service';
import { PayFeesService } from './config/pay-fees.service';
import {
  CreateProviderConfigDto,
  FeeScheduleDto,
  UpdateProviderConfigDto,
} from './dto/pay.dto';

/* FR-PAY-001 / FR-PAY-015 — provider registry, per-branch provider config, fee schedules */
@Controller('payments')
@UseGuards(JwtAuthGuard, PermissionGuard, PciGuard)
export class PayAdminController {
  constructor(
    private readonly configs: PayConfigService,
    private readonly fees: PayFeesService,
  ) {}

  @Get('providers')
  @RequirePermission('pay.provider.view', { scope: 'any' })
  providers() {
    return this.configs.providers();
  }

  @Get('configs')
  @RequirePermission('pay.provider.view', { scope: 'any' })
  list() {
    return this.configs.list();
  }

  @Get('configs/:id')
  @RequirePermission('pay.provider.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.configs.get(id);
  }

  @Post('configs')
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  create(
    @Body() dto: CreateProviderConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configs.create(dto, user.claims.sub);
  }

  @Patch('configs/:id')
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProviderConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configs.update(id, dto, user.claims.sub);
  }

  @Post('configs/:id/actions/test')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  test(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configs.test(id, user.claims.sub);
  }

  @Post('configs/:id/actions/enable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  enable(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configs.setEnabled(id, true, user.claims.sub);
  }

  @Post('configs/:id/actions/disable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  disable(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.configs.setEnabled(id, false, user.claims.sub);
  }

  @Delete('configs/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  async remove(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.configs.remove(id);
  }

  @Get('fees')
  @RequirePermission('pay.provider.view', { scope: 'any' })
  listFees() {
    return this.fees.list();
  }

  @Put('fees')
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  putFee(
    @Body() dto: FeeScheduleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.fees.upsert(dto, user.claims.sub);
  }

  @Delete('fees/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('pay.provider.manage', { scope: 'any' })
  async removeFee(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.fees.remove(id);
  }
}
