import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';
import { EinvoicingModule } from '../einvoicing/einvoicing.module';
import { RestaurantModule } from '../organization/restaurant/restaurant.module';
import { ReportsRegistryModule } from '../reports-registry/reports-registry.module';

import { PosReceiptsBuilder } from './pos-receipts.builder';
import { PurReceiptsBuilder } from './pur-receipts.builder';
import { ReceiptsController } from './receipts.controller';
import { ReceiptsService } from './receipts.service';
import { SalReceiptsBuilder } from './sal-receipts.builder';

/*
 * X5 - the shared print template (72 mm thermal receipt by default, A4 as an
 * option) of every customer-facing financial document and of the purchasing
 * documents. Read-only on the other modules' tables: it prints what they froze.
 */
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    EinvoicingModule,
    ReportsRegistryModule,
  ],
  controllers: [ReceiptsController],
  providers: [
    ReceiptsService,
    PosReceiptsBuilder,
    SalReceiptsBuilder,
    PurReceiptsBuilder,
  ],
  exports: [ReceiptsService],
})
export class ReceiptsModule {}
