import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { AccountingModule } from '../../accounting/accounting.module';
import { UomModule } from '../../uom/uom.module';

import { StockMovementsController } from './stock-movements.controller';
import { StockMovementsRepository } from './stock-movements.repository';
import { StockMovementsService } from './stock-movements.service';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    UomModule,
    RestaurantModule,
    AccountingModule,
  ],

  controllers: [StockMovementsController],

  providers: [StockMovementsService, StockMovementsRepository],

  exports: [StockMovementsService],
})
export class StockMovementsModule {}
