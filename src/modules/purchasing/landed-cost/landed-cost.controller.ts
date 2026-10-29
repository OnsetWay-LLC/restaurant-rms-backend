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

import {
  CreateLandedCostDto,
  ListLandedCostsQueryDto,
  ReverseLandedCostDto,
  UpdateLandedCostDto,
} from './dto/landed-cost.dto';
import { LandedCostService } from './landed-cost.service';

/* FR-PUR-013 — landed cost */
@Controller('purchasing/landed-costs')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LandedCostController {
  constructor(private readonly landedCosts: LandedCostService) {}

  @Get()
  @RequirePermission('pur.landedcost.view', { scope: 'any' })
  list(
    @Query() query: ListLandedCostsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.landedCosts.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('pur.landedcost.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.landedCosts.get(id, scope);
  }

  @Post()
  @RequirePermission('pur.landedcost.create', { scope: 'any' })
  create(
    @Body() dto: CreateLandedCostDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.landedCosts.create(dto, user, scope);
  }

  @Patch(':id')
  @RequirePermission('pur.landedcost.create', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLandedCostDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.landedCosts.update(id, dto, user, scope);
  }

  @Delete(':id')
  @RequirePermission('pur.landedcost.create', { scope: 'any' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.landedCosts.remove(id, scope);
  }

  @Post(':id/actions/post')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.landedcost.post', { scope: 'any' })
  post(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.landedCosts.post(id, user, scope);
  }

  @Post(':id/actions/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.landedcost.post', { scope: 'any' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseLandedCostDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.landedCosts.reverse(id, dto, user, scope);
  }
}
