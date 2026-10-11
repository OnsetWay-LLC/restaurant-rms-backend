import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { BulkShiftAssignmentDto } from './dto/bulk-shift-assignment.dto';
import { CreateCheckInDto } from './dto/create-check-in.dto';
import { CreateCorrectionDto } from './dto/create-correction.dto';
import { CreateShiftAssignmentDto } from './dto/create-shift-assignment.dto';
import { CreateShiftTemplateDto } from './dto/create-shift-template.dto';
import { ListApprovalsQueryDto } from './dto/list-approvals-query.dto';
import { ListCheckInsQueryDto } from './dto/list-check-ins-query.dto';
import { ListShiftAssignmentsQueryDto } from './dto/list-shift-assignments-query.dto';
import { ListShiftTemplatesQueryDto } from './dto/list-shift-templates-query.dto';
import { ListSummariesQueryDto } from './dto/list-summaries-query.dto';
import { MyRangeQueryDto } from './dto/my-range-query.dto';
import { RecomputeSummariesDto } from './dto/recompute-summaries.dto';
import { RejectDto } from './dto/reject.dto';
import { UpdateBranchSettingsDto } from './dto/update-branch-settings.dto';
import { UpdateShiftTemplateDto } from './dto/update-shift-template.dto';

import { AttendanceApprovalsService } from './attendance-approvals.service';
import { AttendancePunchesService } from './attendance-punches.service';
import { AttendanceSettingsService } from './attendance-settings.service';
import { AttendanceShiftsService } from './attendance-shifts.service';
import { AttendanceSummaryService } from './attendance-summary.service';

/*
 * The "me" endpoints filter by the caller's own employee id, so they
 * need no branch filter.
 */
const OWN_RECORDS_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

/*
 * ATT — attendance (FR-ATT-001..009).
 */
@Controller('attendance')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AttendanceController {
  constructor(
    private readonly settingsService: AttendanceSettingsService,
    private readonly shiftsService: AttendanceShiftsService,
    private readonly punchesService: AttendancePunchesService,
    private readonly approvalsService: AttendanceApprovalsService,
    private readonly summaryService: AttendanceSummaryService,
  ) {}

  /* ------------------------------ settings ------------------------ */

  @Get('branches/:branchId/settings')
  @RequirePermission('att.settings.configure', { scope: 'any' })
  getSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settingsService.getSettings(branchId, scope);
  }

  @Put('branches/:branchId/settings')
  @RequirePermission('att.settings.configure', { scope: 'any' })
  updateSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: UpdateBranchSettingsDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settingsService.updateSettings(
      branchId,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  /* ------------------------------ shift templates ----------------- */

  @Post('shift-templates')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.shift_template.configure', { scope: 'any' })
  createTemplate(
    @Body() dto: CreateShiftTemplateDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.createTemplate(
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Get('shift-templates')
  @RequirePermission('att.shift.view', { scope: 'any' })
  getTemplates(
    @Query() query: ListShiftTemplatesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.getTemplates(query, scope);
  }

  @Get('shift-templates/:id')
  @RequirePermission('att.shift.view', { scope: 'any' })
  getTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.getTemplate(id, scope);
  }

  @Patch('shift-templates/:id')
  @RequirePermission('att.shift_template.configure', { scope: 'any' })
  updateTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateShiftTemplateDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.updateTemplate(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  /* ------------------------------ shift assignments --------------- */

  @Post('shift-assignments')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.shift.assign', { scope: 'any' })
  createAssignment(
    @Body() dto: CreateShiftAssignmentDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.createAssignment(
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post('shift-assignments/bulk')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.shift.assign', { scope: 'any' })
  bulkAssign(
    @Body() dto: BulkShiftAssignmentDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.bulkAssign(dto, currentUser.claims.sub, scope);
  }

  @Get('shift-assignments')
  @RequirePermission('att.shift.view', { scope: 'any' })
  getAssignments(
    @Query() query: ListShiftAssignmentsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.getAssignments(query, scope);
  }

  @Delete('shift-assignments/:id')
  @RequirePermission('att.shift.assign', { scope: 'any' })
  deleteAssignment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shiftsService.deleteAssignment(id, scope);
  }

  /* ------------------------------ punches ------------------------- */

  @Post('check-ins')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.check_in.create', { scope: 'any' })
  punch(
    @Body() dto: CreateCheckInDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @Req() req: Request,
  ) {
    return this.punchesService.punch(dto, {
      userId: currentUser.claims.sub,
      clientIp: req.ip ?? req.socket.remoteAddress,
    });
  }

  @Get('me/today')
  @RequirePermission('att.check_in.create', { scope: 'any' })
  myToday(@CurrentUser() currentUser: AuthenticatedUserContext) {
    return this.punchesService.myToday(currentUser.claims.sub);
  }

  /*
   * My schedule (the employee has no att.shift.view).
   */
  @Get('me/shift-assignments')
  @RequirePermission('att.check_in.create', { scope: 'any' })
  async myShiftAssignments(
    @Query() query: MyRangeQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ) {
    const employee = await this.punchesService.getMyEmployee(
      currentUser.claims.sub,
    );

    return this.shiftsService.getAssignments(
      {
        employee_id: employee.id,
        date_from: query.date_from,
        date_to: query.date_to,
      },
      OWN_RECORDS_SCOPE,
    );
  }

  @Get('me/check-ins')
  @RequirePermission('att.check_in.create', { scope: 'any' })
  myCheckIns(
    @Query() query: MyRangeQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ) {
    return this.punchesService.myCheckIns(currentUser.claims.sub, query);
  }

  @Get('check-ins')
  @RequirePermission('att.check_in.view', { scope: 'any' })
  getCheckIns(
    @Query() query: ListCheckInsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.punchesService.getCheckIns(query, scope);
  }

  /* ------------------------------ corrections --------------------- */

  @Post('correction-requests')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.correction.create', { scope: 'any' })
  createCorrection(
    @Body() dto: CreateCorrectionDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ) {
    return this.approvalsService.createCorrection(
      dto,
      currentUser.claims.sub,
      currentUser.authorization.assignments,
    );
  }

  @Get('me/correction-requests')
  @RequirePermission('att.correction.create', { scope: 'any' })
  myCorrections(
    @Query() query: ListApprovalsQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ) {
    return this.approvalsService.myCorrections(currentUser.claims.sub, query);
  }

  @Get('correction-requests')
  @RequirePermission('att.correction.approve', { scope: 'any' })
  getCorrections(
    @Query() query: ListApprovalsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.approvalsService.getCorrections(query, scope);
  }

  @Post('correction-requests/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.correction.approve', { scope: 'any' })
  approveCorrection(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.approvalsService.approveCorrection(
      id,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post('correction-requests/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.correction.approve', { scope: 'any' })
  rejectCorrection(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.approvalsService.rejectCorrection(
      id,
      dto.reason,
      currentUser.claims.sub,
      scope,
    );
  }

  /* ------------------------------ summaries & overtime ------------ */

  @Get('daily-summaries')
  @RequirePermission('att.summary.view', { scope: 'any' })
  getSummaries(
    @Query() query: ListSummariesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.summaryService.getSummaries(query, scope);
  }

  @Post('daily-summaries/recompute')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.summary.recompute', { scope: 'any' })
  recompute(
    @Body() dto: RecomputeSummariesDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.summaryService.recompute(dto, scope);
  }

  @Get('overtime-records')
  @RequirePermission('att.overtime.approve', { scope: 'any' })
  getOvertime(
    @Query() query: ListApprovalsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.approvalsService.getOvertime(query, scope);
  }

  @Post('overtime-records/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.overtime.approve', { scope: 'any' })
  approveOvertime(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.approvalsService.decideOvertime(
      id,
      'approved',
      null,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post('overtime-records/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.overtime.approve', { scope: 'any' })
  rejectOvertime(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.approvalsService.decideOvertime(
      id,
      'rejected',
      dto.reason.trim(),
      currentUser.claims.sub,
      scope,
    );
  }
}
