import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { CalculationLogQueryDto, ComputeTaxDto } from './dto/compute.dto';
import { TaxEngineService } from './tax-engine.service';
import type {
  CalculationLogDetail,
  CalculationLogRow,
  ComputeResult,
} from './tax-engine.types';

/*
 * TAX part T-2 — tax engine and calculation log.
 * The POS / sales / delivery modules call TaxEngineService inside the
 * backend; this endpoint is the preview for the screens.
 */
@Controller('tax')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxEngineController {
  constructor(private readonly engine: TaxEngineService) {}

  @Post('compute')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('tax.compute.preview', {
    scope: 'branch',
    branchSource: 'body',
    branchKey: 'branch_id',
  })
  compute(
    @Body() dto: ComputeTaxDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ComputeResult> {
    return this.engine.compute(dto, user.claims.sub, { preview: true });
  }

  @Get('calculation-log')
  @RequirePermission('tax.calculation_log.view', { scope: 'tenant' })
  logs(@Query() query: CalculationLogQueryDto): Promise<{
    items: CalculationLogRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.engine.listLogs(query);
  }

  @Get('calculation-log/:id')
  @RequirePermission('tax.calculation_log.view', { scope: 'tenant' })
  log(@Param('id', ParseUUIDPipe) id: string): Promise<CalculationLogDetail> {
    return this.engine.getLog(id);
  }
}
