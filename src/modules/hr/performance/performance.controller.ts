import {
  Body,
  Controller,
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
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateCriterionDto, UpdateCriterionDto } from './dto/criterion.dto';
import {
  AcknowledgeReviewDto,
  CreateReviewDto,
  ListReviewsQueryDto,
  UpdateReviewDto,
} from './dto/review.dto';

import { PerformanceService } from './performance.service';
import type {
  PerformanceReviewDetail,
  PerformanceReviewView,
  ReviewCriterion,
} from './performance.types';

class ListCriteriaQueryDto {
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  include_inactive?: boolean;
}

/*
 * Phase 6 — performance reviews.
 */
@Controller('hr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PerformanceController {
  constructor(private readonly performanceService: PerformanceService) {}

  @Get('review-criteria')
  @RequirePermission('hr.performance.review', { scope: 'any' })
  listCriteria(
    @Query() query: ListCriteriaQueryDto,
  ): Promise<ReviewCriterion[]> {
    return this.performanceService.listCriteria(
      query.include_inactive ?? false,
    );
  }

  @Post('review-criteria')
  @RequirePermission('hr.performance.configure', { scope: 'tenant' })
  createCriterion(
    @Body() dto: CreateCriterionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReviewCriterion> {
    return this.performanceService.createCriterion(dto, user.claims.sub);
  }

  @Patch('review-criteria/:id')
  @RequirePermission('hr.performance.configure', { scope: 'tenant' })
  updateCriterion(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCriterionDto,
  ): Promise<ReviewCriterion> {
    return this.performanceService.updateCriterion(id, dto);
  }

  @Post('performance-reviews')
  @RequirePermission('hr.performance.review', { scope: 'any' })
  create(
    @Body() dto: CreateReviewDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    return this.performanceService.create(dto, user.claims.sub, scope);
  }

  @Get('performance-reviews')
  @RequirePermission('hr.performance.view', { scope: 'any' })
  list(
    @Query() query: ListReviewsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    items: PerformanceReviewView[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.performanceService.list(query, scope);
  }

  @Get('performance-reviews/:id')
  @RequirePermission('hr.performance.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    return this.performanceService.getDetail(id, scope);
  }

  @Patch('performance-reviews/:id')
  @RequirePermission('hr.performance.review', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateReviewDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    return this.performanceService.update(id, dto, user.claims.sub, scope);
  }

  @Post('performance-reviews/:id/actions/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.performance.review', { scope: 'any' })
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PerformanceReviewDetail> {
    return this.performanceService.submit(id, user.claims.sub, scope);
  }

  /* ------------------------------ employee ------------------------ */

  @Get('me/performance-reviews')
  mine(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PerformanceReviewDetail[]> {
    return this.performanceService.listMine(user.claims.sub);
  }

  @Post('me/performance-reviews/:id/acknowledge')
  @HttpCode(HttpStatus.OK)
  acknowledge(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AcknowledgeReviewDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PerformanceReviewDetail> {
    return this.performanceService.acknowledge(
      id,
      dto.comment,
      user.claims.sub,
    );
  }
}
