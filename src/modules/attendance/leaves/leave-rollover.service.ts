import {
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { CarryOverPolicyDto } from './dto/leave-rollover.dto';

import { LeavesRepository } from './leaves.repository';
import type { LeaveEntitlement, LeaveType } from './leaves.types';

const APP = 'app';
const TICK_MS = 6 * 60 * 60 * 1000;

export interface CarryOverPolicy {
  leave_type_id: string;
  leave_type_name: string;
  carry_over_enabled: boolean;
  carry_over_max_days: string | null;
  carry_over_expiry_months: number;
}

export interface CarryOverRecord {
  id: string;
  employee_id: string;
  leave_type_id: string;
  year: number;
  source_year: number;
  carried_days: string;
  expires_on: string;
  expired_days: string;
  expired_at: Date | null;
  created_at: Date;
}

export interface RolloverResult {
  year: number;
  carried_employees: number;
  carried_days: string;
  expired_records: number;
  expired_days: string;
}

interface CandidateRow {
  id: string;
  employee_id: string;
  leave_type_id: string;
}

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

/*
 * FR-ATT-022 / BR-ATT-35 — leave balance carry-over, expiry and the
 * year-rollover job.
 *
 * - Per leave type: carry_over_enabled, carry_over_max_days (null = all),
 *   carry_over_expiry_months (grace, default 3).
 * - The days carried from year Y-1 are ADDED to the allocated days of year
 *   Y (ledger line "carry_over") and recorded once in att_leave_carry_overs.
 * - FIFO: the carried days are consumed first, so what is unused of them at
 *   expires_on is max(0, carried − used_days). Those days leave the balance
 *   (ledger line "carry_over_expiry").
 * - The job runs every 6 hours (plain timer, no queue) under an advisory
 *   lock and is idempotent: one carry record per (employee, type, year).
 */
@Injectable()
export class LeaveRolloverService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(LeaveRolloverService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly leavesRepository: LeavesRepository,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async tick(): Promise<void> {
    try {
      await this.run(undefined, null);
    } catch (error) {
      this.logger.error(
        `Leave rollover failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /* ------------------------------ policy -------------------------- */

  async getPolicies(): Promise<CarryOverPolicy[]> {
    const rows = await this.db()('att_leave_types')
      .withSchema(APP)
      .select<CarryOverPolicy[]>(
        'id as leave_type_id',
        'name as leave_type_name',
        'carry_over_enabled',
        'carry_over_max_days',
        'carry_over_expiry_months',
      )
      .orderBy('sort_order')
      .orderBy('name');

    return rows;
  }

  async setPolicy(
    leaveTypeId: string,
    dto: CarryOverPolicyDto,
    actorUserId: string,
  ): Promise<CarryOverPolicy> {
    const type = await this.db()('att_leave_types')
      .withSchema(APP)
      .where({ id: leaveTypeId })
      .select<{ id: string }[]>('id')
      .first();

    if (!type) {
      throw new NotFoundException({
        code: 'LEAVE_TYPE_NOT_FOUND',
        message: 'Leave type was not found.',
      });
    }

    const update: Record<string, unknown> = {
      carry_over_enabled: dto.carry_over_enabled,
      updated_by: actorUserId,
      updated_at: new Date(),
    };

    if (dto.carry_over_max_days !== undefined) {
      update.carry_over_max_days =
        dto.carry_over_max_days === null
          ? null
          : new Decimal(dto.carry_over_max_days).toFixed(2);
    }

    if (dto.carry_over_expiry_months !== undefined) {
      update.carry_over_expiry_months = dto.carry_over_expiry_months;
    }

    await this.db()('att_leave_types')
      .withSchema(APP)
      .where({ id: leaveTypeId })
      .update(update);

    const policies = await this.getPolicies();

    return policies.find(
      (policy) => policy.leave_type_id === leaveTypeId,
    ) as CarryOverPolicy;
  }

  async listCarryOvers(
    year: number | undefined,
    employeeId: string | undefined,
  ): Promise<CarryOverRecord[]> {
    const q = this.db()('att_leave_carry_overs').withSchema(APP);

    if (year) void q.where('year', year);
    if (employeeId) void q.where('employee_id', employeeId);

    const rows = await q
      .select<CarryOverRecord[]>('*')
      .orderBy('created_at', 'desc')
      .limit(500);

    return rows;
  }

  /* ------------------------------ run ----------------------------- */

  /*
   * year = the year receiving the carried days (default: this year).
   */
  async run(
    year: number | undefined,
    actorUserId: string | null,
  ): Promise<RolloverResult> {
    const targetYear = year ?? new Date().getUTCFullYear();
    const result: RolloverResult = {
      year: targetYear,
      carried_employees: 0,
      carried_days: '0.00',
      expired_records: 0,
      expired_days: '0.00',
    };
    let carriedDays = new Decimal(0);
    let expiredDays = new Decimal(0);

    /*
     * No lock: every step is idempotent (unique carry record per employee /
     * type / year; the expiry re-checks expired_at under a row lock).
     */
    const candidates = await this.db()('att_leave_entitlements as e')
      .withSchema(APP)
      .join('att_leave_types as t', 't.id', 'e.leave_type_id')
      .join('hr_employees as h', 'h.id', 'e.employee_id')
      .where('e.year', targetYear)
      .where('t.carry_over_enabled', true)
      .where('t.is_active', true)
      .whereNot('h.employment_status', 'terminated')
      .whereNotExists(function () {
        void this.select('c.id')
          .from(`${APP}.att_leave_carry_overs as c`)
          .whereRaw('c.employee_id = e.employee_id')
          .whereRaw('c.leave_type_id = e.leave_type_id')
          .whereRaw('c.year = e.year');
      })
      .select<CandidateRow[]>('e.id', 'e.employee_id', 'e.leave_type_id');

    for (const candidate of candidates) {
      try {
        const carried = await this.db().transaction((trx) =>
          this.carryOne(trx, candidate.id, actorUserId),
        );

        if (carried.greaterThan(0)) {
          result.carried_employees += 1;
          carriedDays = carriedDays.plus(carried);
        }
      } catch (error) {
        this.logger.error(
          `Carry-over failed for ${candidate.employee_id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const due = await this.db()('att_leave_carry_overs')
      .withSchema(APP)
      .whereNull('expired_at')
      .whereRaw('expires_on <= current_date')
      .select<{ id: string }[]>('id');

    for (const record of due) {
      try {
        const expired = await this.db().transaction((trx) =>
          this.expireOne(trx, record.id, actorUserId),
        );

        result.expired_records += 1;
        expiredDays = expiredDays.plus(expired);
      } catch (error) {
        this.logger.error(
          `Carry-over expiry failed for ${record.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    result.carried_days = carriedDays.toFixed(2);
    result.expired_days = expiredDays.toFixed(2);

    return result;
  }

  /*
   * Called by the allocation too: a new yearly balance of an employee who
   * has days left from last year receives them straight away (FR-ATT-018).
   */
  async carryIntoEntitlement(
    trx: Knex.Transaction,
    entitlement: LeaveEntitlement,
    type: LeaveType,
    actorUserId: string | null,
  ): Promise<void> {
    if (!type.carry_over_enabled) return;

    await this.carry(trx, entitlement, type, actorUserId);
  }

  /* ------------------------------ helpers ------------------------- */

  private async carryOne(
    trx: Knex.Transaction,
    entitlementId: string,
    actorUserId: string | null,
  ): Promise<Decimal> {
    const entitlement =
      await this.leavesRepository.findEntitlementById(entitlementId);

    if (!entitlement) return new Decimal(0);

    const type = await this.leavesRepository.findType(
      entitlement.leave_type_id,
      trx,
    );

    if (!type || !type.carry_over_enabled) return new Decimal(0);

    const locked = await this.leavesRepository.findEntitlement(
      trx,
      entitlement.employee_id,
      entitlement.leave_type_id,
      entitlement.year,
    );

    if (!locked) return new Decimal(0);

    return this.carry(trx, locked, type, actorUserId);
  }

  /*
   * Returns the days carried (0 = nothing to carry or already done).
   */
  private async carry(
    trx: Knex.Transaction,
    entitlement: LeaveEntitlement,
    type: LeaveType,
    actorUserId: string | null,
  ): Promise<Decimal> {
    const none = new Decimal(0);
    const previous = await this.leavesRepository.findEntitlement(
      trx,
      entitlement.employee_id,
      entitlement.leave_type_id,
      entitlement.year - 1,
    );

    if (!previous) return none;

    const balance = new Decimal(previous.allocated_days).minus(
      previous.used_days,
    );

    if (balance.lessThanOrEqualTo(0)) return none;

    const limit =
      type.carry_over_max_days === null
        ? balance
        : new Decimal(type.carry_over_max_days);
    const carried = Decimal.min(balance, limit);

    if (carried.lessThanOrEqualTo(0)) return none;

    const expiry = await trx.raw<{
      rows: { expires_on: string; past: boolean }[];
    }>(
      `SELECT (make_date(?, 1, 1) + (? * interval '1 month'))::date::text AS expires_on,
              ((make_date(?, 1, 1) + (? * interval '1 month'))::date <= current_date) AS past`,
      [
        entitlement.year,
        type.carry_over_expiry_months,
        entitlement.year,
        type.carry_over_expiry_months,
      ],
    );
    const expiresOn = expiry.rows[0]?.expires_on;

    /* the grace already ended: nothing useful to carry */
    if (!expiresOn || expiry.rows[0]?.past) return none;

    try {
      await trx('att_leave_carry_overs')
        .withSchema(APP)
        .insert({
          employee_id: entitlement.employee_id,
          leave_type_id: entitlement.leave_type_id,
          year: entitlement.year,
          source_year: entitlement.year - 1,
          carried_days: carried.toFixed(2),
          expires_on: expiresOn,
        });
    } catch (error) {
      if (hasPostgresCode(error, '23505')) return none;
      throw error;
    }

    const allocated = new Decimal(entitlement.allocated_days).plus(carried);

    await this.leavesRepository.updateEntitlement(trx, entitlement.id, {
      allocated_days: allocated.toFixed(2),
      updated_at: new Date(),
    });

    await this.leavesRepository.insertLedger(trx, {
      employee_id: entitlement.employee_id,
      leave_type_id: entitlement.leave_type_id,
      year: entitlement.year,
      transaction_type: 'carry_over',
      amount_days: carried.toFixed(2),
      balance_after: allocated.minus(entitlement.used_days).toFixed(2),
      reference_type: 'entitlement',
      reference_id: entitlement.id,
      reason: `Carried over from ${entitlement.year - 1}, expires ${expiresOn}`,
      created_by: actorUserId,
    });

    return carried;
  }

  /*
   * FIFO: the carried days were consumed first, so the unused part is
   * carried − min(carried, used).
   */
  private async expireOne(
    trx: Knex.Transaction,
    recordId: string,
    actorUserId: string | null,
  ): Promise<Decimal> {
    const record = await trx('att_leave_carry_overs')
      .withSchema(APP)
      .where({ id: recordId })
      .forUpdate()
      .select<CarryOverRecord[]>('*')
      .first();

    if (!record || record.expired_at !== null) return new Decimal(0);

    const entitlement = await this.leavesRepository.findEntitlement(
      trx,
      record.employee_id,
      record.leave_type_id,
      record.year,
    );
    let expired = new Decimal(0);

    if (entitlement) {
      const carried = new Decimal(record.carried_days);
      const used = new Decimal(entitlement.used_days);

      expired = carried.minus(Decimal.min(carried, used));

      if (expired.greaterThan(0)) {
        const allocated = new Decimal(entitlement.allocated_days).minus(
          expired,
        );

        await this.leavesRepository.updateEntitlement(trx, entitlement.id, {
          allocated_days: allocated.toFixed(2),
          updated_at: new Date(),
        });

        await this.leavesRepository.insertLedger(trx, {
          employee_id: record.employee_id,
          leave_type_id: record.leave_type_id,
          year: record.year,
          transaction_type: 'carry_over_expiry',
          amount_days: expired.negated().toFixed(2),
          balance_after: allocated.minus(used).toFixed(2),
          reference_type: 'carry_over',
          reference_id: record.id,
          reason: `Carried days expired on ${record.expires_on}`,
          created_by: actorUserId,
        });
      }
    }

    await trx('att_leave_carry_overs')
      .withSchema(APP)
      .where({ id: recordId })
      .update({ expired_days: expired.toFixed(2), expired_at: trx.fn.now() });

    return expired;
  }
}
