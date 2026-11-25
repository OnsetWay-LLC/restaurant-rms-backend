import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  IsIn,
  IsNotEmpty,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { SelfService } from '../../../auth/decorators/self-service.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { AttendanceRepository } from '../attendance.repository';
import { RejectDto } from '../dto/reject.dto';

import { AbsencesService } from './absences.service';
import { DisciplinaryService } from './disciplinary.service';
import { ApproveSheetDto } from './dto/approve-sheet.dto';
import { CreateDisciplinaryDto } from './dto/create-disciplinary.dto';
import { LatenessPolicyDto } from './dto/lateness-policy.dto';
import { ListAbsencesQueryDto } from './dto/list-absences-query.dto';
import { ListDisciplinaryQueryDto } from './dto/list-disciplinary-query.dto';
import { ListSheetsQueryDto } from './dto/list-sheets-query.dto';
import { MyPeriodQueryDto } from './dto/my-period-query.dto';
import { BranchPeriodDto } from './dto/period.dto';
import { RunAbsencesDto } from './dto/run-absences.dto';
import { VoidAbsenceDto } from './dto/void-absence.dto';
import { MonthlySheetsService } from './monthly-sheets.service';

class ActionDecisionDto {
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @ValidateIf((dto: ActionDecisionDto) => dto.decision === 'reject')
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason?: string;
}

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
 * Phase 4 — absences, lateness, penalties / incentives, monthly sheets.
 */
@Controller()
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DisciplineController {
  constructor(
    private readonly absencesService: AbsencesService,
    private readonly disciplinaryService: DisciplinaryService,
    private readonly sheetsService: MonthlySheetsService,
    private readonly attendanceRepository: AttendanceRepository,
  ) {}

  /* ------------------------------ absences ------------------------ */

  @Post('attendance/absences/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.absence.run', { scope: 'any' })
  runAbsences(
    @Body() dto: RunAbsencesDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.absencesService.run(dto, user.claims.sub, scope);
  }

  @Get('attendance/absences')
  @RequirePermission('att.summary.view', { scope: 'any' })
  listAbsences(
    @Query() query: ListAbsencesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.absencesService.list(query, scope);
  }

  @Post('attendance/absences/:id/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.absence.void', { scope: 'any' })
  voidAbsence(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidAbsenceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.absencesService.voidAbsence(id, dto, user.claims.sub, scope);
  }

  /* ------------------------------ lateness ------------------------ */

  @Get('attendance/lateness-policy')
  @RequirePermission('att.lateness.evaluate', { scope: 'any' })
  getPolicy() {
    return this.disciplinaryService.getPolicy();
  }

  @Put('attendance/lateness-policy')
  @RequirePermission('att.lateness_policy.configure', { scope: 'tenant' })
  setPolicy(
    @Body() dto: LatenessPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.disciplinaryService.setPolicy(dto, user.claims.sub);
  }

  @Post('attendance/lateness/evaluate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.lateness.evaluate', { scope: 'any' })
  evaluateLateness(
    @Body() dto: BranchPeriodDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.disciplinaryService.evaluateLateness(
      dto,
      user.claims.sub,
      scope,
    );
  }

  /* ------------------------------ penalties / incentives ---------- */

  @Post('hr/disciplinary-actions')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('hr.disciplinary_action.create', { scope: 'any' })
  createAction(
    @Body() dto: CreateDisciplinaryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.disciplinaryService.create(dto, user.claims.sub, scope);
  }

  @Get('hr/disciplinary-actions')
  @RequirePermission('hr.disciplinary_action.view', { scope: 'any' })
  listActions(
    @Query() query: ListDisciplinaryQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.disciplinaryService.list(query, scope);
  }

  @Get('hr/disciplinary-actions/:id')
  @RequirePermission('hr.disciplinary_action.view', { scope: 'any' })
  getAction(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.disciplinaryService.getOne(id, scope);
  }

  @Post('hr/disciplinary-actions/:id/decision')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.disciplinary_action.approve', { scope: 'any' })
  decideAction(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ActionDecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.disciplinaryService.decide(
      id,
      dto.decision,
      dto.reason,
      user.claims.sub,
      scope,
    );
  }

  @Post('hr/disciplinary-actions/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.disciplinary_action.create', { scope: 'any' })
  cancelAction(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.disciplinaryService.cancel(id, user.claims.sub, scope);
  }

  @Get('hr/me/disciplinary-actions')
  @SelfService('att.check_in.create', 'self')
  async myActions(
    @Query() query: ListDisciplinaryQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const employeeId = await this.attendanceRepository.findEmployeeIdByUser(
      user.claims.sub,
    );

    if (!employeeId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    return this.disciplinaryService.list(
      { ...query, status: query.status ?? 'approved' },
      null,
      employeeId,
    );
  }

  /* ------------------------------ monthly sheets ------------------ */

  @Post('attendance/monthly-sheets/generate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.monthly_sheet.generate', { scope: 'any' })
  generateSheets(
    @Body() dto: BranchPeriodDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.sheetsService.generate(dto, user.claims.sub, scope);
  }

  /*
   * My monthly sheet with its days (null before HR generates it).
   */
  @Get('attendance/me/monthly-sheets')
  @SelfService('att.check_in.create', 'self')
  async mySheet(
    @Query() query: MyPeriodQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const employeeId = await this.attendanceRepository.findEmployeeIdByUser(
      user.claims.sub,
    );

    if (!employeeId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    const [sheet] = await this.sheetsService.list(
      { employee_id: employeeId, period: query.period },
      OWN_RECORDS_SCOPE,
    );

    return sheet
      ? this.sheetsService.getOne(sheet.id, OWN_RECORDS_SCOPE)
      : null;
  }

  @Get('attendance/monthly-sheets')
  @RequirePermission('att.monthly_sheet.view', { scope: 'any' })
  listSheets(
    @Query() query: ListSheetsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.sheetsService.list(query, scope);
  }

  @Get('attendance/monthly-sheets/:id')
  @RequirePermission('att.monthly_sheet.view', { scope: 'any' })
  getSheet(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.sheetsService.getOne(id, scope);
  }

  @Post('attendance/monthly-sheets/:id/manager-approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.monthly_sheet.approve', { scope: 'any' })
  managerApprove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Body() dto: ApproveSheetDto,
  ) {
    return this.sheetsService.managerApprove(
      id,
      user.claims.sub,
      scope,
      dto?.reason,
    );
  }

  @Post('attendance/monthly-sheets/:id/hr-approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.monthly_sheet.hr_approve', { scope: 'any' })
  hrApprove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Body() dto: ApproveSheetDto,
  ) {
    return this.sheetsService.hrApprove(
      id,
      user.claims.sub,
      scope,
      dto?.reason,
    );
  }

  @Post('attendance/monthly-sheets/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.monthly_sheet.hr_approve', { scope: 'any' })
  rejectSheet(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.sheetsService.reject(id, dto.reason, user.claims.sub, scope);
  }
}
