import { Module } from '@nestjs/common';

import { AuthModule } from '../../../auth/auth.module';
import { DatabaseModule } from '../../../database/database.module';

import { AccountingModule } from '../../accounting/accounting.module';
import { NotificationsModule } from '../../notifications/notifications.module';
import { RestaurantModule } from '../../organization/restaurant/restaurant.module';

import { IdempotencyService } from '../../purchasing/common/idempotency.service';

import { AdvanceDeductionsService } from './advance-deductions.service';
import { AdvanceExtrasController } from './advance-extras.controller';
import { AdvanceFollowupService } from './advance-followup.service';
import { AdvancePolicyService } from './advance-policy.service';
import { AdvancesController } from './advances.controller';
import { AdvancesRepository } from './advances.repository';
import { AdvancesService } from './advances.service';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RestaurantModule,
    NotificationsModule,
    AccountingModule,
  ],
  controllers: [AdvancesController, AdvanceExtrasController],
  providers: [
    AdvancesRepository,
    AdvancesService,
    AdvanceDeductionsService,
    AdvancePolicyService,
    AdvanceFollowupService,
    IdempotencyService,
  ],
  exports: [AdvanceDeductionsService],
})
export class HrAdvancesModule {}
