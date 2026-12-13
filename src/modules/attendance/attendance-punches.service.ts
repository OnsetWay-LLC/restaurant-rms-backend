import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { CreateCheckInDto } from './dto/create-check-in.dto';
import { ListCheckInsQueryDto } from './dto/list-check-ins-query.dto';
import { MyRangeQueryDto } from './dto/my-range-query.dto';

import { AttendanceRepository } from './attendance.repository';
import { AttendanceSummaryService } from './attendance-summary.service';
import type {
  AttEmployeeRow,
  BranchSettings,
  CheckIn,
  DailySummary,
  PunchDirection,
  ShiftAssignment,
} from './attendance.types';
import {
  assertRange,
  distanceMeters,
  isIpAllowed,
  normalizeIp,
} from './attendance.utils';

type PunchState = 'out' | 'in' | 'on_break';

/*
 * A night shift stays on the day it started: a punch within 16 hours
 * of the previous one continues the same work day.
 */
const CONTINUE_DAY_HOURS = 16;

const ALLOWED_NEXT: Record<PunchState, PunchDirection[]> = {
  out: ['check_in'],
  in: ['check_out', 'break_start'],
  on_break: ['break_end'],
};

export interface PunchContext {
  userId: string;
  clientIp: string | undefined;
}

/*
 * FR-ATT-001 / 003 — punches from our own system.
 * The branch decides how a punch is verified:
 * ip (branch network) | gps (geofence) | ip_or_gps | ip_and_gps.
 */
@Injectable()
export class AttendancePunchesService {
  constructor(
    private readonly repository: AttendanceRepository,
    private readonly summaryService: AttendanceSummaryService,
  ) {}

  async punch(
    dto: CreateCheckInDto,
    context: PunchContext,
  ): Promise<{
    check_in: CheckIn;
    state: PunchState;
    summary: DailySummary | null;
  }> {
    const employee = await this.getMyEmployee(context.userId);

    if (dto.client_generated_id) {
      const existing = await this.repository.findByClientId(
        dto.client_generated_id,
      );

      if (existing) {
        if (existing.employee_id !== employee.id) {
          throw new ConflictException({
            code: 'CLIENT_ID_IN_USE',
            message: 'client_generated_id was already used.',
          });
        }

        return this.punchResult(existing);
      }
    }

    if (employee.employment_status !== 'active') {
      throw new ForbiddenException({
        code: 'EMPLOYEE_NOT_ACTIVE',
        message: 'Only an active employee can punch (BR-ATT-02).',
      });
    }

    const branch = await this.repository.findBranch(employee.branch_id);
    const settings = await this.repository.findSettings(employee.branch_id);

    if (!branch || !settings) {
      throw new UnprocessableEntityException({
        code: 'ATTENDANCE_NOT_CONFIGURED',
        message: 'Attendance settings of your branch are not configured yet.',
      });
    }

    const verification = this.verify(
      settings,
      dto,
      normalizeIp(context.clientIp),
    );

    const checkIn = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockEmployee(trx, employee.id);

      const now = new Date();
      const last = await this.repository.findLastPunchSince(
        employee.id,
        new Date(now.getTime() - CONTINUE_DAY_HOURS * 3600000),
        trx,
      );

      let workDate: string;
      let assignment: ShiftAssignment | undefined;

      if (dto.direction !== 'check_in' && last) {
        workDate = last.work_date;
        assignment = await this.repository.findDayAssignment(
          employee.id,
          workDate,
          trx,
        );
      } else {
        assignment = await this.repository.findAssignmentAt(employee.id, now);
        workDate =
          assignment?.work_date ??
          (await this.repository.localDate(now, branch.timezone_code));
      }

      const dayPunches = await this.repository.listDayPunches(
        employee.id,
        workDate,
        trx,
      );
      const state = this.stateOf(dayPunches);

      if (!ALLOWED_NEXT[state].includes(dto.direction)) {
        throw new ConflictException({
          code: 'INVALID_PUNCH_SEQUENCE',
          message: `You cannot ${dto.direction.replace('_', ' ')} now (current state: ${state}).`,
          current_state: state,
          allowed: ALLOWED_NEXT[state],
        });
      }

      const saved = await this.repository.insertCheckIn(trx, {
        employee_id: employee.id,
        branch_id: employee.branch_id,
        work_date: workDate,
        shift_assignment_id: assignment?.id ?? null,
        direction: dto.direction,
        method: 'self_service',
        occurred_at: now,
        server_received_at: now,
        client_occurred_at: dto.client_occurred_at ?? null,
        verified_by: verification.verified_by,
        client_ip: verification.ip,
        geo_lat: dto.geo_lat ?? null,
        geo_lng: dto.geo_lng ?? null,
        geo_accuracy_meters: dto.geo_accuracy_meters ?? null,
        distance_meters: verification.distance,
        client_generated_id: dto.client_generated_id ?? null,
        created_by: context.userId,
      });

      await this.summaryService.computeDay(trx, employee.id, workDate);

      return saved;
    });

    return this.punchResult(checkIn);
  }

  /*
   * GET /attendance/me/today — what the punch screen needs.
   */
  async myToday(userId: string): Promise<{
    employee: Pick<
      AttEmployeeRow,
      'id' | 'employee_code' | 'full_name' | 'branch_id'
    >;
    work_date: string;
    state: PunchState;
    allowed: PunchDirection[];
    check_in_mode: string | null;
    assignment: ShiftAssignment | null;
    punches: CheckIn[];
    summary: DailySummary | null;
  }> {
    const employee = await this.getMyEmployee(userId);
    const branch = await this.repository.findBranch(employee.branch_id);
    const settings = await this.repository.findSettings(employee.branch_id);
    const now = new Date();

    const last = await this.repository.findLastPunchSince(
      employee.id,
      new Date(now.getTime() - CONTINUE_DAY_HOURS * 3600000),
    );
    const lastPunches = last
      ? await this.repository.listDayPunches(employee.id, last.work_date)
      : [];
    const open = last !== undefined && this.stateOf(lastPunches) !== 'out';

    const assignmentNow = await this.repository.findAssignmentAt(
      employee.id,
      now,
    );
    const workDate = open
      ? last.work_date
      : (assignmentNow?.work_date ??
        (await this.repository.localDate(now, branch?.timezone_code ?? 'UTC')));

    const punches = open
      ? lastPunches
      : await this.repository.listDayPunches(employee.id, workDate);
    const state = this.stateOf(punches);

    return {
      employee: {
        id: employee.id,
        employee_code: employee.employee_code,
        full_name: employee.full_name,
        branch_id: employee.branch_id,
      },
      work_date: workDate,
      state,
      allowed: ALLOWED_NEXT[state],
      check_in_mode: settings?.check_in_mode ?? null,
      assignment:
        (await this.repository.findDayAssignment(employee.id, workDate)) ??
        null,
      punches,
      summary:
        (await this.repository.findSummary(employee.id, workDate)) ?? null,
    };
  }

  async myCheckIns(userId: string, query: MyRangeQueryDto): Promise<CheckIn[]> {
    assertRange(query.date_from, query.date_to);

    const employee = await this.getMyEmployee(userId);

    return this.repository.listMyCheckIns(
      employee.id,
      query.date_from,
      query.date_to,
    );
  }

  async getCheckIns(query: ListCheckInsQueryDto, scope: DataScope) {
    assertRange(query.date_from, query.date_to);

    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return this.repository.listCheckIns(
      {
        branch_id: query.branch_id,
        employee_id: query.employee_id,
        date_from: query.date_from,
        date_to: query.date_to,
      },
      scope,
    );
  }

  async getMyEmployee(userId: string): Promise<AttEmployeeRow> {
    const employeeId = await this.repository.findEmployeeIdByUser(userId);
    const employee = employeeId
      ? await this.repository.findEmployee(employeeId)
      : undefined;

    if (!employee) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    return employee;
  }

  stateOf(punches: CheckIn[]): PunchState {
    const last = punches[punches.length - 1];

    switch (last?.direction) {
      case 'check_in':
      case 'break_end':
        return 'in';
      case 'break_start':
        return 'on_break';
      default:
        return 'out';
    }
  }

  private async punchResult(checkIn: CheckIn) {
    const punches = await this.repository.listDayPunches(
      checkIn.employee_id,
      checkIn.work_date,
    );

    return {
      check_in: checkIn,
      state: this.stateOf(punches),
      summary:
        (await this.repository.findSummary(
          checkIn.employee_id,
          checkIn.work_date,
        )) ?? null,
    };
  }

  /*
   * BR-ATT-04 / FR-ATT-003 — network and / or location check.
   */
  private verify(
    settings: BranchSettings,
    dto: CreateCheckInDto,
    ip: string | null,
  ): {
    verified_by: 'ip' | 'gps' | 'ip_and_gps';
    ip: string | null;
    distance: number | null;
  } {
    const ipOk = isIpAllowed(ip, settings.allowed_ips);
    const hasLocation = dto.geo_lat !== undefined && dto.geo_lng !== undefined;
    const hasCenter =
      settings.center_lat !== null && settings.center_lng !== null;

    const distance =
      hasLocation && hasCenter
        ? distanceMeters(
            Number(settings.center_lat),
            Number(settings.center_lng),
            dto.geo_lat as number,
            dto.geo_lng as number,
          )
        : null;
    const gpsOk =
      distance !== null &&
      distance <= settings.radius_meters + settings.accuracy_margin_meters;

    const outsideNetwork = () =>
      new ForbiddenException({
        code: 'OUTSIDE_BRANCH_NETWORK',
        message: 'Punching is allowed only from the branch network.',
        client_ip: ip,
      });
    const locationRequired = () =>
      new UnprocessableEntityException({
        code: 'LOCATION_REQUIRED',
        message: 'Your location (geo_lat, geo_lng) is required to punch.',
      });
    const outsideGeofence = () =>
      new UnprocessableEntityException({
        code: 'OUTSIDE_GEOFENCE',
        message: 'You are outside the branch area.',
        distance_meters: distance,
        allowed_meters:
          settings.radius_meters + settings.accuracy_margin_meters,
      });

    switch (settings.check_in_mode) {
      case 'ip':
        if (!ipOk) throw outsideNetwork();
        break;

      case 'gps':
        if (!hasLocation) throw locationRequired();
        if (!gpsOk) throw outsideGeofence();
        break;

      case 'ip_or_gps':
        if (!ipOk && !gpsOk) {
          if (!hasLocation) throw locationRequired();
          throw outsideGeofence();
        }
        break;

      case 'ip_and_gps':
        if (!ipOk) throw outsideNetwork();
        if (!hasLocation) throw locationRequired();
        if (!gpsOk) throw outsideGeofence();
        break;
    }

    return {
      verified_by: ipOk && gpsOk ? 'ip_and_gps' : ipOk ? 'ip' : 'gps',
      ip,
      distance,
    };
  }
}
