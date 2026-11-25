import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { RunEosProvisionDto } from './dto/eos-provision.dto';
import { EosProvisionService } from './eos-provision.service';
import type {
  EosProvisionRow,
  EosProvisionRunResult,
} from './eos-provision.service';

@Controller('hr/eos-provisions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EosProvisionController {
  constructor(private readonly service: EosProvisionService) {}

  @Get()
  @RequirePermission('hr.payroll.view', { scope: 'any' })
  list(@Query('period') period?: string): Promise<EosProvisionRow[]> {
    return this.service.list(period);
  }

  @Post('run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.payroll.approve', { scope: 'any' })
  run(
    @Body() dto: RunEosProvisionDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<EosProvisionRunResult> {
    return this.service.run(dto.period, currentUser.claims.sub);
  }
}
