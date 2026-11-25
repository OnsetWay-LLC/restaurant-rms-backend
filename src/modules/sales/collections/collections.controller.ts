import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { SalAlertsService } from '../common/sal-alerts.service';
import { setPageHeaders } from '../common/sal-paging';
import { SalSettingsService } from '../common/sal-settings.service';

import { ListAlertsQueryDto, UpdateSettingsDto } from './collections.dto';
import { SalJobsService } from './sal-jobs.service';

/* the accountant's inbox: overdue invoices, promises, blocked billing */
@Controller('sales/alerts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SalAlertsController {
  constructor(private readonly alerts: SalAlertsService) {}

  @Get()
  @RequirePermission('sal.alert.view', { scope: 'any' })
  async list(
    @Query() query: ListAlertsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.alerts.list(query);

    setPageHeaders(res, result);

    return result;
  }

  @Post(':id/resolve')
  @RequirePermission('sal.collection.manage', { scope: 'any' })
  resolve(@Param('id', ParseUUIDPipe) id: string) {
    return this.alerts.resolve(id);
  }
}

@Controller('sales/settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SalSettingsController {
  constructor(
    private readonly settings: SalSettingsService,
    private readonly jobs: SalJobsService,
  ) {}

  @Get()
  @RequirePermission('sal.settings.view', { scope: 'any' })
  get() {
    return this.settings.get();
  }

  @Patch()
  @RequirePermission('sal.settings.configure', { scope: 'any' })
  update(
    @Body() dto: UpdateSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(dto, user);
  }

  /* run the daily jobs now (also what the timer does once a day) */
  @Post('run-daily-jobs')
  @RequirePermission('sal.settings.configure', { scope: 'any' })
  runDaily() {
    return this.jobs.runDaily();
  }
}
