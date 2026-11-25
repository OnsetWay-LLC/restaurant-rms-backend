import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { AccountingModule } from '../../accounting/accounting.module';
import { NotificationsModule } from '../../notifications/notifications.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';
import { HrAdvancesModule } from '../advances/advances.module';
import { HrTipsModule } from '../tips/tips.module';

import { EmployeeStatementController } from './employee-statement.controller';
import { EmployeeStatementService } from './employee-statement.service';
import { EndOfServiceService } from './end-of-service.service';
import { EosProvisionController } from './eos-provision.controller';
import { EosProvisionService } from './eos-provision.service';
import { PayrollConfigService } from './payroll-config.service';
import { PayrollController } from './payroll.controller';
import { PayrollRepository } from './payroll.repository';
import { PayrollService } from './payroll.service';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    AccountingModule,
    HrAdvancesModule,
    HrTipsModule,
    NotificationsModule,
  ],
  controllers: [
    PayrollController,
    EmployeeStatementController,
    EosProvisionController,
  ],
  providers: [
    PayrollRepository,
    PayrollConfigService,
    PayrollService,
    EndOfServiceService,
    EosProvisionService,
    EmployeeStatementService,
  ],
})
export class HrPayrollModule {}
