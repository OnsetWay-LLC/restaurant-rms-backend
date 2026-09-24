import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';

import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { UpdateRestaurantDto } from './dto/update-restaurant.dto';
import { RestaurantService } from './restaurant.service';

import type { RestaurantProfile } from './restaurant.types';

@Controller('organization/restaurant')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RestaurantController {
  constructor(private readonly restaurantService: RestaurantService) {}

  @Get()
  @RequirePermission('org.restaurant.view', {
    scope: 'tenant',
  })
  getProfile(): Promise<RestaurantProfile> {
    return this.restaurantService.getProfile();
  }

  @Patch()
  @RequirePermission('org.restaurant.update', {
    scope: 'tenant',
  })
  updateProfile(
    @Body()
    updateRestaurantDto: UpdateRestaurantDto,
  ): Promise<RestaurantProfile> {
    return this.restaurantService.updateProfile(updateRestaurantDto);
  }
}
