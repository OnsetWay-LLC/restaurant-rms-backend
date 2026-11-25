import { Controller, Get, UseGuards } from '@nestjs/common';

import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { IntegrityService } from './integrity.service';
import type { IntegrityReport } from './integrity.service';

/*
 * Accounting integrity report (read-only).
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class IntegrityController {
  constructor(private readonly integrity: IntegrityService) {}

  @Get('integrity-check')
  @RequirePermission('acc.general-ledger.view', { scope: 'any' })
  run(): Promise<IntegrityReport> {
    return this.integrity.run();
  }
}
