import {
  Body,
  Controller,
  Get,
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
import { CreateManualVisitDto, ListVisitsQueryDto } from '../dto/visit.dto';

import { VisitsService } from './visits.service';

/* FR-CRM-004 — customer visits. */
@Controller('customers/:customerId/visits')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class VisitsController {
  constructor(private readonly visits: VisitsService) {}

  @Get()
  @RequirePermission('crm.visit.view', { scope: 'any' })
  list(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: ListVisitsQueryDto,
  ) {
    return this.visits.list(customerId, query);
  }

  /* a visit is written at the branch where the customer came */
  @Post()
  @RequirePermission('crm.visit.create', {
    scope: 'branch',
    branchKey: 'branch_id',
    branchSource: 'body',
  })
  create(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: CreateManualVisitDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.visits.createManual(customerId, dto, user);
  }
}
