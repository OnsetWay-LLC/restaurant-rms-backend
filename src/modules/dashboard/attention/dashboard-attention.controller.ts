import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { IsOptional, IsUUID } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { DashboardAttentionService } from './dashboard-attention.service';

export class AttentionQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/*
 * Any signed-in user: each kind carries its own permission rule inside the
 * service, and a kind he may not see is simply not in the list.
 */
@Controller('dashboard/attention')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DashboardAttentionController {
  constructor(private readonly attention: DashboardAttentionService) {}

  @Get()
  get(
    @Query() query: AttentionQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ generated_at: string; items: Record<string, unknown>[] }> {
    return this.attention.attention(query.branch_id ?? null, user);
  }
}
