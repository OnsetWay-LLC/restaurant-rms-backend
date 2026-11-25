import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { ReportsRegistryModule } from '../../reports-registry/reports-registry.module';
import { AccountingModule } from '../accounting.module';

import { TaxReturnOutputController } from './tax-return-output.controller';
import { TaxReturnOutputService } from './tax-return-output.service';

/*
 * T2_TAX_RETURN: the official-style output of a tax return. A separate
 * module so that AccountingModule does not import the reports registry
 * (which would make the two modules depend on each other).
 */
@Module({
  imports: [
    AuthModule,
    RestaurantModule,
    AccountingModule,
    ReportsRegistryModule,
  ],
  controllers: [TaxReturnOutputController],
  providers: [TaxReturnOutputService, JwtAuthGuard, PermissionGuard],
})
export class TaxReturnOutputModule {}
