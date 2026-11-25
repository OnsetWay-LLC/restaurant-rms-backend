import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { PosIdempotencyService } from '../common/pos-idempotency.service';

import {
  CloseBusinessDayDto,
  CreateHandoverDto,
  LinkDepositDto,
  ListBusinessDaysQueryDto,
  ListHandoversQueryDto,
} from './dto/ses-day.dto';
import { SesDayService } from './ses-day.service';
import { SesHandoverService } from './ses-handover.service';

/* FR-SES-010 */
@Controller('work-periods/business-days')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BusinessDaysController {
  constructor(
    private readonly days: SesDayService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Get()
  @RequirePermission('ses.report.view', { scope: 'any' })
  list(
    @Query() query: ListBusinessDaysQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.days.list(query, scope);
  }

  @Post('actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.business-day.update', { scope: 'any' })
  close(
    @Body() dto: CloseBusinessDayDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      'ses.day.close',
      user.claims.sub,
      dto,
      () => this.days.close(dto, user, scope),
    );
  }
}

/* FR-SES-015 */
@Controller('work-periods/cash-handovers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CashHandoversController {
  constructor(
    private readonly handovers: SesHandoverService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Get()
  @RequirePermission('ses.handover.view', { scope: 'any' })
  list(
    @Query() query: ListHandoversQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.handovers.list(query, scope);
  }

  @Post()
  @RequirePermission('ses.handover.create', { scope: 'any' })
  create(
    @Body() dto: CreateHandoverDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      'ses.handover.create',
      user.claims.sub,
      dto,
      () => this.handovers.create(dto, user, scope),
    );
  }

  @Post(':id/actions/link-deposit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.handover.create', { scope: 'any' })
  linkDeposit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkDepositDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.handovers.linkDeposit(id, dto, user, scope);
  }
}
