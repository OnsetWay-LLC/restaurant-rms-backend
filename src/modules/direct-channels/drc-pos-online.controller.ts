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
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { DrcPosAcceptService } from './drc-pos-accept.service';

export class OnlineOrdersQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsIn(['pending', 'accepted', 'rejected', 'cancelled', 'all'])
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class AcceptOnlineOrderDto {
  @IsUUID()
  terminal_id!: string;
}

export class LinkOnlineOrderDto {
  @IsUUID()
  pos_order_id!: string;

  @IsOptional()
  @IsUUID()
  terminal_id?: string;
}

export class RejectOnlineOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

/* D16: the cashier's online-orders inbox. Permission: pos.order.create (view: pos.order.view). */
@Controller('pos/online-orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DrcPosOnlineController {
  constructor(private readonly service: DrcPosAcceptService) {}

  @Get()
  @RequirePermission('pos.order.view', { scope: 'any' })
  list(
    @Query() query: OnlineOrdersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.list(query, scope);
  }

  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.create', { scope: 'any' })
  accept(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AcceptOnlineOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.accept(id, dto.terminal_id, user, scope);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.create', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectOnlineOrderDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.reject(id, dto.reason, scope);
  }
}

/* the frontend's current two-step flow: POST /direct/orders/:id/accept { pos_order_id, terminal_id } */
@Controller('direct/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DrcOrderAcceptLinkController {
  constructor(private readonly service: DrcPosAcceptService) {}

  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.create', { scope: 'any' })
  link(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkOnlineOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.link(
      id,
      dto.pos_order_id,
      dto.terminal_id,
      user,
      scope,
    );
  }
}
