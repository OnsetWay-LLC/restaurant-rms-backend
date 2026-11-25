import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsNumber, IsOptional, IsUUID, Min } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { ItemWeightsService } from './item-weights.service';
import type { ItemWeightRow } from './item-weights.service';

class ListItemWeightsQueryDto {
  @IsOptional()
  @IsUUID()
  item_id?: string;
}

class SetItemWeightDto {
  /* kg of ONE base unit of the item */
  @IsNumber({ maxDecimalPlaces: 6, allowNaN: false, allowInfinity: false })
  @Min(0.000001)
  weight_per_base_unit!: number;
}

/* FR-PUR-013 — item weights for the weight allocation method */
@Controller('purchasing/item-weights')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ItemWeightsController {
  constructor(private readonly weights: ItemWeightsService) {}

  @Get()
  @RequirePermission('pur.landedcost.view', { scope: 'any' })
  list(@Query() query: ListItemWeightsQueryDto): Promise<ItemWeightRow[]> {
    return this.weights.list(query.item_id);
  }

  @Put(':itemId')
  @RequirePermission('pur.itemweight.manage', { scope: 'any' })
  set(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SetItemWeightDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ItemWeightRow[]> {
    return this.weights.set(itemId, dto.weight_per_base_unit, user.claims.sub);
  }

  @Delete(':itemId')
  @RequirePermission('pur.itemweight.manage', { scope: 'any' })
  remove(
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ): Promise<{ deleted: true }> {
    return this.weights.remove(itemId);
  }
}
