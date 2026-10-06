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
import { LeaveBalancesService } from './leaves/leave-balances.service';
import { LeaveRequestsService } from './leaves/leave-requests.service';
import { LeavesController } from './leaves/leaves.controller';
import { LeavesRepository } from './leaves/leaves.repository';
import { ShortLeavesService } from './leaves/short-leaves.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule],

  controllers: [AttendanceController, LeavesController],

  providers: [
    AttendanceRepository,
    AttendanceSummaryService,
    AttendanceSettingsService,
    AttendanceShiftsService,
    AttendancePunchesService,
    AttendanceApprovalsService,
    LeavesRepository,
    LeaveBalancesService,
    LeaveRequestsService,
    ShortLeavesService,
  ],

  exports: [AttendanceSummaryService],
})
export class AttendanceModule {}
