import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  ExpiringAgreementsQueryDto,
  ListSupplierScoresQueryDto,
  OverrideSupplierScoreDto,
  RecalculateSupplierScoresDto,
} from './dto/supplier-score.dto';
import { SupplierItemsService } from './supplier-items.service';
import type { ExpiringAgreement } from './supplier-items.service';
import { SupplierScoreSnapshotsService } from './supplier-score-snapshots.service';
import type { SupplierScoreSnapshot } from './supplier-score-snapshots.service';

/* the calendar month before today, as [first day, last day] */
export function previousMonth(today: Date): { from: string; to: string } {
  const first = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1),
  );
  const last = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0),
  );

  return {
    from: first.toISOString().slice(0, 10),
    to: last.toISOString().slice(0, 10),
  };
}

/*
 * FR-PUR-002 expiry alerts · FR-PUR-003 / BR-PUR-15 stored scores.
 */
@Controller('purchasing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SupplierAlertsController {
  constructor(
    private readonly items: SupplierItemsService,
    private readonly snapshots: SupplierScoreSnapshotsService,
  ) {}

  @Get('supplier-items/expiring')
  @RequirePermission('pur.supplieritem.alerts', { scope: 'any' })
  expiring(
    @Query() query: ExpiringAgreementsQueryDto,
  ): Promise<ExpiringAgreement[]> {
    return this.items.expiring(query.days ?? 30);
  }

  @Get('supplier-scores')
  @RequirePermission('pur.score.view', { scope: 'any' })
  list(
    @Query() query: ListSupplierScoresQueryDto,
  ): Promise<SupplierScoreSnapshot[]> {
    return this.snapshots.list(query);
  }

  @Post('supplier-scores/recalculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.score.recalculate', { scope: 'any' })
  recalculate(@Body() dto: RecalculateSupplierScoresDto) {
    const range =
      dto.from && dto.to
        ? { from: dto.from, to: dto.to }
        : previousMonth(new Date());

    return this.snapshots.recalculate(range.from, range.to);
  }

  @Post('supplier-scores/:id/override')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.score.override', { scope: 'any' })
  override(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OverrideSupplierScoreDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<SupplierScoreSnapshot> {
    return this.snapshots.override(id, dto, user.claims.sub);
  }

  @Delete('supplier-scores/:id/override')
  @RequirePermission('pur.score.override', { scope: 'any' })
  clearOverride(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<SupplierScoreSnapshot> {
    return this.snapshots.clearOverride(id);
  }
}
