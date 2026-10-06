import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { AccountingModule } from '../../accounting/accounting.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { PayrollConfigService } from './payroll-config.service';
import { PayrollController } from './payroll.controller';
import { PayrollRepository } from './payroll.repository';
import { PayrollService } from './payroll.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, AccountingModule],
  controllers: [PayrollController],
  providers: [PayrollRepository, PayrollConfigService, PayrollService],
})
export class HrPayrollModule {}
