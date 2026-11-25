import { Module } from '@nestjs/common';

import { AuthModule } from '../../auth/auth.module';
import { DatabaseModule } from '../../database/database.module';

import { NotificationsModule } from '../notifications/notifications.module';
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
import { LeaveRolloverController } from './leaves/leave-rollover.controller';
import { LeaveRolloverService } from './leaves/leave-rollover.service';
import { LeavesController } from './leaves/leaves.controller';
import { LeavesRepository } from './leaves/leaves.repository';
import { ShortLeavesService } from './leaves/short-leaves.service';
import { AbsencesService } from './discipline/absences.service';
import { DisciplinaryService } from './discipline/disciplinary.service';
import { DisciplineController } from './discipline/discipline.controller';
import { DisciplineRepository } from './discipline/discipline.repository';
import { MonthlySheetsService } from './discipline/monthly-sheets.service';

@Module({
  imports: [DatabaseModule, AuthModule, RestaurantModule, NotificationsModule],

  controllers: [
    AttendanceController,
    LeavesController,
    DisciplineController,
    LeaveRolloverController,
  ],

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
    LeaveRolloverService,
    ShortLeavesService,
    DisciplineRepository,
    AbsencesService,
    DisciplinaryService,
    MonthlySheetsService,
  ],

  exports: [AttendanceSummaryService],
})
export class AttendanceModule {}
