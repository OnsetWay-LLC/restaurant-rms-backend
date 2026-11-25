import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { UomModule } from '../../uom/uom.module';

import {
  ReservationsController,
  WarehouseRulesController,
} from './inventory-wave.controllers';
import { ReservationsService } from './reservations.service';
import { WarehouseRulesService } from './warehouse-rules.service';

/*
 * W4_TRF_WHS — FR-INV-010 reservations / available-to-promise and the
 * warehouse rules (FR-WHS-003 / 004 / 005 / 006, BR-WHS-12). The posting
 * checks are plain functions in warehouse-rules.ts, called by the stock
 * movements.
 */
@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, UomModule],

  controllers: [WarehouseRulesController, ReservationsController],

  providers: [WarehouseRulesService, ReservationsService],

  exports: [ReservationsService],
})
export class InventoryWaveModule {}
