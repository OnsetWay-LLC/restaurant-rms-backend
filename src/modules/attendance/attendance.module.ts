import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { RestaurantModule } from '../organization/restaurant/restaurant.module';

import { AttendanceApprovalsService } from './attendance-approvals.service';
import { AttendanceController } from './attendance.controller';
import { AttendancePunchesService } from './attendance-punches.service';
import { AttendanceRepository } from './attendance.repository';
import { AttendanceSettingsService } from './attendance-settings.service';
import { AttendanceShiftsService } from './attendance-shifts.service';
import { AttendanceSummaryService } from './attendance-summary.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [AttendanceController],

  providers: [
    AttendanceRepository,
    AttendanceSummaryService,
    AttendanceSettingsService,
    AttendanceShiftsService,
    AttendancePunchesService,
    AttendanceApprovalsService,
  ],

  exports: [AttendanceSummaryService],
})
export class AttendanceModule {}
