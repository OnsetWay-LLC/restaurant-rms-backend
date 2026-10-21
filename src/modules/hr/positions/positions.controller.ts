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

import { CreatePositionDto } from './dto/create-position.dto';
import { ListPositionsQueryDto } from './dto/list-positions-query.dto';
import { OrgChartQueryDto } from './dto/org-chart-query.dto';
import { UpdatePositionDto } from './dto/update-position.dto';

import { PositionsService } from './positions.service';

@Controller('hr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PositionsController {
  constructor(private readonly positionsService: PositionsService) {}

  /*
   * FR-HRM-004 — positions are restaurant-wide.
   */
  @Post('positions')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('hr.position.create', {
    scope: 'tenant',
  })
  createPosition(
    @Body()
    dto: CreatePositionDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.positionsService.createPosition(dto, currentUser.claims.sub);
  }

  /*
   * Read helper for the frontend (position pickers).
   * Not listed in the SRS; approved as a read-only addition.
   */
  @Get('positions')
  @RequirePermission('hr.position.view', {
    scope: 'any',
  })
  getPositions(
    @Query()
    query: ListPositionsQueryDto,
  ) {
    return this.positionsService.getPositions(query);
  }

  @Get('positions/:id')
  @RequirePermission('hr.position.view', {
    scope: 'any',
  })
  getPosition(
    @Param('id', ParseUUIDPipe)
    id: string,
  ) {
    return this.positionsService.getPosition(id);
  }

  /*
   * FR-HRM-004 — rename, move in the hierarchy, deactivate.
   */
  @Patch('positions/:id')
  @RequirePermission('hr.position.update', {
    scope: 'tenant',
  })
  updatePosition(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    dto: UpdatePositionDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.positionsService.updatePosition(
      id,
      dto,
      currentUser.claims.sub,
    );
  }

  /*
   * Brings back an archived position (?status=archived on the list).
   */
  @Post('positions/:id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.position.update', {
    scope: 'tenant',
  })
  restorePosition(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.positionsService.restorePosition(id, currentUser.claims.sub);
  }

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete('positions/:id')
  @RequirePermission('hr.position.update', {
    scope: 'tenant',
  })
  deletePosition(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.positionsService.deletePosition(id, currentUser.claims.sub);
  }

  /*
   * FR-HRM-004 — org chart; employees filtered by branch scope.
   */
  @Get('org-chart')
  @RequirePermission('hr.position.view', {
    scope: 'any',
  })
  getOrgChart(
    @Query()
    query: OrgChartQueryDto,

    @CurrentDataScope()
    scope: DataScope,
  ) {
    return this.positionsService.getOrgChart(query, scope);
  }
}
