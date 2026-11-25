import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { BooksService } from '../../accounting/books/books.service';
import { FiscalService } from '../../accounting/fiscal/fiscal.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import type { RuleGroup } from '../../accounting/posting-rules/posting-rules.service';
import { RulePostingService } from '../../accounting/posting-rules/rule-posting.service';
import { ActivationGuardService } from '../../glue/activation-guard.service';
import { AdvanceDeductionsService } from '../advances/advance-deductions.service';
import type { DueInstallment } from '../advances/advances.types';
import { applyDueContractSalaries } from '../contracts/contracts.repository';
import { TipDistributionsService } from '../tips/tip-distributions.service';

import { CreatePayrollRunDto } from './dto/create-payroll-run.dto';
import { LinesQueryDto } from './dto/lines-query.dto';

import { NotificationsService } from '../../notifications/notifications.service';

import { PayrollRepository } from './payroll.repository';
import type {
  PayrollComponent,
  PayrollEmployeeRow,
  PayrollLineView,
  PayrollRun,
  PayrollSkippedEmployee,
} from './payroll.types';

const ZERO = new Decimal(0);

function monthEnd(monthStart: string): string {
  const d = new Date(`${monthStart}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);

  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return (
    Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
        86400000,
    ) + 1
  );
}

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function round(value: Decimal): Decimal {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

const SOURCE_LABELS: Record<string, string> = {
  absence: 'Unauthorized absence',
  leave_excess: 'Leave above balance',
  unpaid_leave: 'Unpaid leave',
  short_leave_conversion: 'Short leaves without balance',
};

/*
 * FR-HRM-015 / 016 / 017 — payroll runs.
 * Project decisions: one run per month at the head office for all
 * branches; social security only (employee + employer %, on base salary
 * + allowances + recurring incentives); no income tax.
 *
 * Per employee (BR-HRM-06: only approved monthly sheets are used):
 *   earnings   = base + allowances (+ prorated for partial months)
 *              + approved overtime (weighted minutes × hour value)
 *              + approved bonuses
 *   deductions = salary-deduction days (absence, leave excess, unpaid
 *                leave, short leaves) × day value + approved penalties
 *   gross      = earnings − deductions
 *   net        = gross − employee social security − advance installments
 *
 * Journal entry when approved (per employee branch):
 *   Dr salaries_expense         gross + employer SS (+ penalties)
 *   Cr social_security_payable  employee SS + employer SS
 *   Cr employee_advances        advance installments
 *   Cr salaries_payable         net
 *   Cr employee_penalty_income  penalties (final decision: a penalty is
 *                               income; absence deductions still reduce
 *                               the expense). A book without this
 *                               mapping keeps the old treatment.
 */
@Injectable()
export class PayrollService {
  constructor(
    private readonly payrollRepository: PayrollRepository,
    private readonly postingService: PostingService,
    private readonly mappingsService: MappingsService,
    private readonly booksService: BooksService,
    private readonly fiscalService: FiscalService,
    private readonly advanceDeductions: AdvanceDeductionsService,
    private readonly notifications: NotificationsService,
    private readonly tipDistributions: TipDistributionsService,
    private readonly rulePosting: RulePostingService,
    private readonly activationGuard: ActivationGuardService,
  ) {}

  async create(
    dto: CreatePayrollRunDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PayrollRun> {
    const headOffice = await this.payrollRepository.findHeadOffice();

    if (!headOffice) {
      throw new UnprocessableEntityException({
        code: 'HEAD_OFFICE_NOT_FOUND',
        message:
          'The payroll is prepared at the head office branch; none is set.',
      });
    }

    assertBranchInScope(scope, headOffice.id);
    /* Z1_GLUE: the payroll is run by the head office; refused when its HRM module is not active (enforce_activation) */
    await this.activationGuard.assert(headOffice.id, 'HRM');

    const monthStart = `${dto.period}-01`;

    if (await this.payrollRepository.findOpenRun(monthStart)) {
      throw new ConflictException({
        code: 'PAYROLL_RUN_EXISTS',
        message: 'There is already a payroll run for this month.',
      });
    }

    try {
      const id = await this.payrollRepository.insertRun({
        period_month: monthStart,
        branch_id: headOffice.id,
        currency_code: headOffice.currency_code,
        created_by: actorUserId,
      });

      return this.getRun(id);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === '23505'
      ) {
        throw new ConflictException({
          code: 'PAYROLL_RUN_EXISTS',
          message: 'There is already a payroll run for this month.',
        });
      }
      throw error;
    }
  }

  listRuns(year?: number, status?: string): Promise<PayrollRun[]> {
    return this.payrollRepository.listRuns(year, status);
  }

  async getRun(id: string): Promise<PayrollRun> {
    const run = await this.payrollRepository.findRun(id);

    if (!run) {
      throw new NotFoundException({
        code: 'PAYROLL_RUN_NOT_FOUND',
        message: 'Payroll run was not found.',
      });
    }

    return run;
  }

  async getLines(
    id: string,
    query: LinesQueryDto,
  ): Promise<{
    items: PayrollLineView[];
    total: number;
    page: number;
    limit: number;
  }> {
    await this.getRun(id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    return {
      items: await this.payrollRepository.listLines(id, {
        branch_id: query.branch_id,
        search: query.search?.trim() || undefined,
        limit,
        offset: (page - 1) * limit,
      }),
      total: await this.payrollRepository.countLines(id),
      page,
      limit,
    };
  }

  /*
   * Draft only; recalculating replaces the lines.
   */
  async calculate(
    id: string,
    actorUserId: string,
  ): Promise<{
    run: PayrollRun;
    lines_calculated: number;
    warnings: { employee_id: string; employee_code: string; code: string }[];
    skipped: PayrollSkippedEmployee[];
  }> {
    const warnings: {
      employee_id: string;
      employee_code: string;
      code: string;
    }[] = [];
    let skipped: PayrollSkippedEmployee[] = [];

    await this.payrollRepository.knex.transaction(async (trx) => {
      const run = await this.lockRun(trx, id);

      if (run.status !== 'draft') {
        throw this.invalidStatus(run.status, ['draft']);
      }

      const start = run.period_month;
      const end = monthEnd(start);
      const daysInMonth = daysBetween(start, end);
      const settings = await this.payrollRepository.getSettings(trx);
      const rate = await this.payrollRepository.findRateOn(end, trx);

      if (!rate) {
        throw new UnprocessableEntityException({
          code: 'STATUTORY_CONFIG_MISSING',
          message:
            'Add the social security rates (effective on or before the month end) first.',
        });
      }

      /* G1: a renewal that started meanwhile changes the salary before it is read */
      await applyDueContractSalaries(trx);

      const allEmployees = await this.payrollRepository.listPayrollEmployees(
        trx,
        start,
        end,
      );
      const sheets = new Map(
        (await this.payrollRepository.listSheets(trx, start)).map((row) => [
          row.employee_id,
          row,
        ]),
      );

      /*
       * BR-HRM-06 — the approved monthly sheet is the only source.
       * G1: an employee without an approved sheet is skipped (and listed in
       * `skipped`); the run is made for the others. Nobody approved at all:
       * nothing to run, so the old error stays.
       */
      const notApproved = allEmployees.filter(
        (employee) => sheets.get(employee.id)?.status !== 'approved',
      );

      skipped = notApproved.map((employee) => ({
        employee_id: employee.id,
        employee_code: employee.employee_code,
        full_name: employee.full_name,
        branch_id: employee.branch_id,
        sheet_status: sheets.get(employee.id)?.status ?? 'missing',
        reason: 'ATTENDANCE_NOT_APPROVED',
      }));

      if (
        allEmployees.length > 0 &&
        notApproved.length === allEmployees.length
      ) {
        throw new UnprocessableEntityException({
          code: 'ATTENDANCE_NOT_APPROVED',
          message:
            'Approve the monthly attendance sheets of these employees first.',
          employees: skipped,
        });
      }

      const skippedIds = new Set(notApproved.map((employee) => employee.id));
      const employees = allEmployees.filter(
        (employee) => !skippedIds.has(employee.id),
      );

      const deductions = await this.payrollRepository.listPendingDeductions(
        trx,
        start,
      );
      const actions = await this.payrollRepository.listApprovedActions(
        trx,
        start,
      );
      const dueAdvances = await this.advanceDeductions.listDue(trx, start);
      /* FR-HRM-018: approved tip / service-charge shares of this month */
      const tipShares = await this.tipDistributions.listApprovedForMonth(
        trx,
        start,
      );
      const allowances = new Map(
        (
          await this.payrollRepository.listContractAllowances(trx, start, end)
        ).map((row) => [row.employee_id, row.allowances ?? {}]),
      );

      const divisor = new Decimal(settings.day_divisor);
      const hoursPerDay = new Decimal(settings.hours_per_day);
      const empRate = new Decimal(rate.employee_rate).dividedBy(100);
      const erRate = new Decimal(rate.employer_rate).dividedBy(100);

      const lines: Record<string, unknown>[] = [];
      let totals = {
        earnings: ZERO,
        deductions: ZERO,
        gross: ZERO,
        employeeSs: ZERO,
        employerSs: ZERO,
        advances: ZERO,
        net: ZERO,
      };

      for (const employee of employees) {
        const line = this.calculateLine(employee, {
          start,
          end,
          daysInMonth,
          divisor,
          hoursPerDay,
          empRate,
          erRate,
          sheetWeightedMinutes: new Decimal(
            sheets.get(employee.id)?.approved_overtime_weighted_minutes ?? 0,
          ),
          sheetMinutes: sheets.get(employee.id)?.approved_overtime_minutes ?? 0,
          allowances: allowances.get(employee.id) ?? {},
          deductions: deductions.filter(
            (row) => row.employee_id === employee.id,
          ),
          actions: actions.filter((row) => row.employee_id === employee.id),
          advances: dueAdvances.filter(
            (row) => row.employee_id === employee.id,
          ),
          tips: tipShares.filter((row) => row.employee_id === employee.id),
        });

        for (const code of line.warnings) {
          warnings.push({
            employee_id: employee.id,
            employee_code: employee.employee_code,
            code,
          });
        }

        totals = {
          earnings: totals.earnings.plus(line.earnings),
          deductions: totals.deductions.plus(line.deductions),
          gross: totals.gross.plus(line.gross),
          employeeSs: totals.employeeSs.plus(line.employeeSs),
          employerSs: totals.employerSs.plus(line.employerSs),
          advances: totals.advances.plus(line.advances),
          net: totals.net.plus(line.net),
        };

        lines.push({ payroll_run_id: id, ...line.row });
      }

      await this.payrollRepository.deleteLines(trx, id);
      await this.payrollRepository.insertLines(trx, lines);

      await this.payrollRepository.updateRun(trx, id, {
        employee_count: lines.length,
        total_earnings: money(totals.earnings),
        total_deductions: money(totals.deductions),
        total_gross: money(totals.gross),
        total_employee_ss: money(totals.employeeSs),
        total_employer_ss: money(totals.employerSs),
        total_advance_deductions: money(totals.advances),
        total_net: money(totals.net),
        ss_employee_rate: rate.employee_rate,
        ss_employer_rate: rate.employer_rate,
        day_divisor: settings.day_divisor,
        hours_per_day: settings.hours_per_day,
        calculated_at: new Date(),
        calculated_by: actorUserId,
        rejection_reason: null,
      });
    });

    const run = await this.getRun(id);

    return { run, lines_calculated: run.employee_count, warnings, skipped };
  }

  async submit(id: string, actorUserId: string): Promise<PayrollRun> {
    await this.payrollRepository.knex.transaction(async (trx) => {
      const run = await this.lockRun(trx, id);

      if (run.status !== 'draft')
        throw this.invalidStatus(run.status, ['draft']);

      if (!run.calculated_at) {
        throw new UnprocessableEntityException({
          code: 'PAYROLL_NOT_CALCULATED',
          message: 'Calculate the payroll first.',
        });
      }

      const lines = await this.payrollRepository.allLines(trx, id);
      const negative = lines.filter((line) =>
        new Decimal(line.net_pay).lessThan(0),
      );

      if (negative.length > 0) {
        throw new UnprocessableEntityException({
          code: 'NEGATIVE_NET_PAY',
          message:
            'Some employees have a negative net pay; review their deductions.',
          employees: negative.map((line) => ({
            employee_id: line.employee_id,
            employee_code: line.employee_code,
            net_pay: line.net_pay,
          })),
        });
      }

      await this.payrollRepository.updateRun(trx, id, {
        status: 'pending_approval',
        submitted_at: new Date(),
        submitted_by: actorUserId,
      });

      await this.notifications.notify(trx, {
        type: 'payroll.pending_approval',
        params: this.runParams(run),
        entity: {
          kind: 'payroll_run',
          id,
          label: run.period_month.slice(0, 7),
        },
        branchId: run.branch_id,
        actorUserId,
        recipients: {
          permissions: [
            { code: 'hr.payroll.approve', branchId: run.branch_id },
          ],
        },
        dedupeKey: `payroll.pending_approval:${id}:${Date.now()}`,
      });
    });

    return this.getRun(id);
  }

  /*
   * Final approval: posts the journal entry and marks the salary
   * deductions used. BR-HRM-20: a posted run is not edited.
   */
  async approve(id: string, actorUserId: string): Promise<PayrollRun> {
    await this.payrollRepository.knex.transaction(async (trx) => {
      const run = await this.lockRun(trx, id);

      if (run.status !== 'pending_approval') {
        throw this.invalidStatus(run.status, ['pending_approval']);
      }

      if (run.submitted_by === actorUserId) {
        throw new ForbiddenException({
          code: 'CANNOT_APPROVE_OWN_SUBMISSION',
          message:
            'The payroll must be approved by someone other than who submitted it.',
        });
      }

      const lines = await this.payrollRepository.allLines(trx, id);
      const entryId = await this.postEntry(trx, run, lines, actorUserId);

      const deductionIds = lines.flatMap((line) =>
        line.components
          .filter(
            (component) =>
              component.code === 'attendance_deduction' && component.source_id,
          )
          .map((component) => component.source_id as string),
      );

      await this.payrollRepository.markDeductionsApplied(trx, deductionIds, id);

      /*
       * FR-HRM-013 — advance installments actually deducted.
       */
      await this.tipDistributions.markApplied(
        trx,
        id,
        lines.flatMap((line) =>
          line.components
            .filter(
              (component) => component.code === 'tips' && component.source_id,
            )
            .map((component) => component.source_id as string),
        ),
      );

      await this.advanceDeductions.apply(
        trx,
        id,
        lines.flatMap((line) =>
          line.components
            .filter(
              (component) =>
                component.code === 'advance_installment' && component.source_id,
            )
            .map((component) => ({
              line_id: component.source_id as string,
              amount: component.amount,
            })),
        ),
        actorUserId,
      );

      await this.payrollRepository.updateRun(trx, id, {
        status: 'posted',
        approved_at: new Date(),
        approved_by: actorUserId,
        journal_entry_id: entryId,
      });

      const entity = {
        kind: 'payroll_run',
        id,
        label: run.period_month.slice(0, 7),
      };

      await this.notifications.resolve(trx, entity);
      await this.notifications.notify(trx, {
        type: 'payroll.approved',
        params: this.runParams(run),
        entity,
        branchId: run.branch_id,
        actorUserId,
        recipients: {
          permissions: [{ code: 'hr.payroll.view', branchId: run.branch_id }],
        },
        dedupeKey: `payroll.approved:${id}`,
      });

      for (const line of lines) {
        await this.notifications.notify(trx, {
          type: 'payroll.payslip_ready',
          params: {
            period: run.period_month.slice(0, 7),
            net: new Decimal(line.net_pay).toFixed(2),
            currency_code: run.currency_code,
          },
          entity,
          branchId: run.branch_id,
          actorUserId,
          recipients: {
            userIds: [
              await this.notifications.userOfEmployee(trx, line.employee_id),
            ],
          },
          dedupeKey: `payroll.payslip_ready:${id}:${line.employee_id}`,
        });
      }
    });

    return this.getRun(id);
  }

  async reject(id: string, reason: string): Promise<PayrollRun> {
    await this.payrollRepository.knex.transaction(async (trx) => {
      const run = await this.lockRun(trx, id);

      if (run.status !== 'pending_approval') {
        throw this.invalidStatus(run.status, ['pending_approval']);
      }

      await this.payrollRepository.updateRun(trx, id, {
        status: 'draft',
        rejection_reason: reason.trim(),
        submitted_at: null,
        submitted_by: null,
        approved_by: null,
      });

      const entity = {
        kind: 'payroll_run',
        id,
        label: run.period_month.slice(0, 7),
      };

      await this.notifications.resolve(trx, entity);
      await this.notifications.notify(trx, {
        type: 'payroll.returned',
        params: { ...this.runParams(run), reason: reason.trim() },
        entity,
        branchId: run.branch_id,
        recipients: { userIds: [run.submitted_by] },
        dedupeKey: `payroll.returned:${id}:${Date.now()}`,
      });
    });

    return this.getRun(id);
  }

  async cancel(id: string, actorUserId: string): Promise<PayrollRun> {
    await this.payrollRepository.knex.transaction(async (trx) => {
      const run = await this.lockRun(trx, id);

      if (run.status !== 'draft' && run.status !== 'pending_approval') {
        throw this.invalidStatus(run.status, ['draft', 'pending_approval']);
      }

      await this.payrollRepository.updateRun(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
      });
      await this.notifications.resolve(trx, { kind: 'payroll_run', id });
    });

    return this.getRun(id);
  }

  /*
   * FR-HRM-017 — bank transfer file (CSV). Employees without IBAN are
   * listed as exceptions and left out (BR-HRM-22).
   */
  async bankFile(id: string): Promise<{
    csv: string;
    filename: string;
    included: number;
    total_amount: string;
    exceptions: {
      employee_id: string;
      employee_code: string;
      full_name: string;
      net_pay: string;
    }[];
  }> {
    const run = await this.getRun(id);

    if (run.status !== 'posted') {
      throw new ConflictException({
        code: 'PAYROLL_NOT_APPROVED',
        message: 'The bank file is available after the payroll is approved.',
      });
    }

    const lines = await this.payrollRepository.allLines(
      this.payrollRepository.knex,
      id,
    );
    const included = lines.filter(
      (line) => line.bank_iban && new Decimal(line.net_pay).greaterThan(0),
    );
    const exceptions = lines
      .filter(
        (line) => !line.bank_iban && new Decimal(line.net_pay).greaterThan(0),
      )
      .map((line) => ({
        employee_id: line.employee_id,
        employee_code: line.employee_code,
        full_name: line.employee_full_name,
        net_pay: new Decimal(line.net_pay).toFixed(2),
      }));

    const escape = (value: string) => `"${value.replace(/"/g, '""')}"`;
    const rows = included.map((line) =>
      [
        line.employee_code,
        line.employee_full_name,
        line.bank_name ?? '',
        line.bank_iban ?? '',
        new Decimal(line.net_pay).toFixed(2),
        run.currency_code,
      ]
        .map((value) => escape(String(value)))
        .join(','),
    );
    const total = included.reduce((sum, line) => sum.plus(line.net_pay), ZERO);

    return {
      csv: `\uFEFFemployee_code,full_name,bank_name,iban,amount,currency\n${rows.join('\n')}\n`,
      filename: `payroll-${run.period_month.slice(0, 7)}.csv`,
      included: included.length,
      total_amount: total.toFixed(2),
      exceptions,
    };
  }

  /*
   * FR-HRM-018 — the logged-in employee's own posted payslips.
   */
  async myPayslips(userId: string, year: number): Promise<PayrollLineView[]> {
    const employee = await this.payrollRepository.findEmployeeByUser(userId);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_PROFILE_NOT_FOUND',
        message: 'Your user is not linked to an employee.',
      });
    }

    return this.payrollRepository.listEmployeePayslips(employee.id, year);
  }

  /* ------------------------------ calculation --------------------- */

  private calculateLine(
    employee: PayrollEmployeeRow,
    input: {
      start: string;
      end: string;
      daysInMonth: number;
      divisor: Decimal;
      hoursPerDay: Decimal;
      empRate: Decimal;
      erRate: Decimal;
      sheetWeightedMinutes: Decimal;
      sheetMinutes: number;
      allowances: Record<string, number>;
      deductions: { id: string; source_type: string; days: string }[];
      actions: {
        id: string;
        action_type: string;
        reason: string;
        amount: string | null;
        days: string | null;
        is_recurring: boolean;
      }[];
      advances: DueInstallment[];
      tips: { id: string; amount: string }[];
    },
  ) {
    const warnings: string[] = [];
    const components: PayrollComponent[] = [];

    /*
     * Partial month (hired / terminated inside it): prorated by
     * calendar days employed.
     */
    const from =
      employee.hire_date > input.start ? employee.hire_date : input.start;
    const to =
      employee.termination_date && employee.termination_date < input.end
        ? employee.termination_date
        : input.end;
    const employedDays = Math.max(0, daysBetween(from, to));
    const fraction = new Decimal(employedDays).dividedBy(input.daysInMonth);

    const fullBase = new Decimal(employee.base_salary);
    const base = fullBase.times(fraction);
    const dayValue = fullBase.dividedBy(input.divisor);
    const hourValue = dayValue.dividedBy(input.hoursPerDay);

    components.push({
      code: 'base_salary',
      type: 'earning',
      label: 'Base salary',
      amount: money(base),
    });

    let allowances = ZERO;

    for (const [name, value] of Object.entries(input.allowances)) {
      const amount = new Decimal(value).times(fraction);
      allowances = allowances.plus(amount);
      components.push({
        code: 'allowance',
        type: 'earning',
        label: name,
        amount: money(amount),
      });
    }

    const overtime = input.sheetWeightedMinutes.dividedBy(60).times(hourValue);

    if (overtime.greaterThan(0)) {
      components.push({
        code: 'overtime',
        type: 'earning',
        label: `Overtime (${input.sheetMinutes} min, weighted ${input.sheetWeightedMinutes.toFixed(2)})`,
        amount: money(overtime),
      });
    }

    let bonus = ZERO;
    let recurringBonus = ZERO;
    let penalty = ZERO;

    for (const action of input.actions) {
      const amount =
        action.amount !== null
          ? new Decimal(action.amount)
          : new Decimal(action.days ?? 0).times(dayValue);

      if (action.action_type === 'incentive') {
        bonus = bonus.plus(amount);
        if (action.is_recurring) recurringBonus = recurringBonus.plus(amount);
        components.push({
          code: action.is_recurring ? 'recurring_bonus' : 'bonus',
          type: 'earning',
          label: action.reason,
          amount: money(amount),
          days: action.days ?? undefined,
          source_id: action.id,
        });
      } else {
        penalty = penalty.plus(amount);
        components.push({
          code: 'penalty',
          type: 'deduction',
          label: action.reason,
          amount: money(amount),
          days: action.days ?? undefined,
          source_id: action.id,
        });
      }
    }

    let attendance = ZERO;

    for (const deduction of input.deductions) {
      const amount = new Decimal(deduction.days).times(dayValue);
      attendance = attendance.plus(amount);
      components.push({
        code: 'attendance_deduction',
        type: 'deduction',
        label: SOURCE_LABELS[deduction.source_type] ?? deduction.source_type,
        amount: money(amount),
        days: new Decimal(deduction.days).toFixed(2),
        source_id: deduction.id,
      });
    }

    /*
     * FR-HRM-018 — tips / service charge: a separate earning, outside the
     * social security base.
     */
    let tipsTotal = ZERO;

    for (const share of input.tips) {
      const amount = new Decimal(share.amount);

      tipsTotal = tipsTotal.plus(amount);
      components.push({
        code: 'tips',
        type: 'earning',
        label: 'Tips and service charge',
        amount: money(amount),
        source_id: share.id,
      });
    }

    const earnings = base
      .plus(allowances)
      .plus(overtime)
      .plus(bonus)
      .plus(tipsTotal);
    const deductions = attendance.plus(penalty);
    const gross = earnings.minus(deductions);

    /*
     * Social security base (project decision 2026-10-07): base salary
     * + allowances + recurring incentives.
     */
    const ssBase = employee.social_security_enrolled
      ? base.plus(allowances).plus(recurringBonus)
      : ZERO;
    /*
     * Rounded first so the journal entry balances to the last fils.
     */
    const grossR = round(gross);
    const employeeSs = round(ssBase.times(input.empRate));
    const employerSs = round(ssBase.times(input.erRate));
    let net = grossR.minus(employeeSs);

    if (employeeSs.greaterThan(0)) {
      components.push({
        code: 'social_security_employee',
        type: 'deduction',
        label: 'Social security (employee)',
        amount: money(employeeSs),
      });
      components.push({
        code: 'social_security_employer',
        type: 'info',
        label: 'Social security (employer)',
        amount: money(employerSs),
      });
    }

    /*
     * FR-HRM-013 / BR-ADV-08 — advance installments, oldest first,
     * never more than the remaining net pay; a shortfall stays due and
     * the next payroll takes it.
     */
    let advances = ZERO;
    const percentTaken = new Set<string>();

    for (const due of input.advances) {
      const available = Decimal.max(ZERO, net.minus(advances));
      let outstanding = new Decimal(due.outstanding);

      /*
       * FR-ADV-006 — "percent of salary" plan: one installment a month =
       * percent of this month's gross (or net) pay, never more than the
       * balance left.
       */
      if (due.percent_of_salary) {
        if (percentTaken.has(due.advance_id)) continue;

        percentTaken.add(due.advance_id);
        outstanding = Decimal.min(
          round(
            (due.percentage_base === 'net' ? net : grossR)
              .times(due.percent_of_salary)
              .dividedBy(100),
          ),
          new Decimal(due.advance_remaining),
        );
      }
      const take = Decimal.min(outstanding, available);

      if (take.lessThan(outstanding)) {
        warnings.push('ADVANCE_PARTIALLY_DEDUCTED');
      }

      if (take.greaterThan(0)) {
        advances = advances.plus(take);
        components.push({
          code: 'advance_installment',
          type: 'deduction',
          label: `Advance ${due.request_number} (installment ${due.installment_number}, ${due.due_month.slice(0, 7)})`,
          amount: money(take),
          source_id: due.line_id,
        });
      }
    }

    net = net.minus(advances);

    if (!employee.bank_iban) warnings.push('MISSING_BANK_IBAN');
    if (fullBase.isZero()) warnings.push('ZERO_BASE_SALARY');
    if (net.lessThan(0)) warnings.push('NEGATIVE_NET_PAY');
    if (employedDays < input.daysInMonth) warnings.push('PARTIAL_MONTH');

    return {
      earnings,
      deductions,
      gross: grossR,
      employeeSs,
      employerSs,
      advances,
      net,
      warnings,
      row: {
        employee_id: employee.id,
        branch_id: employee.branch_id,
        payable_days: fraction
          .times(input.divisor)
          .toDecimalPlaces(2)
          .toFixed(2),
        base_salary: money(base),
        allowances_amount: money(allowances),
        overtime_amount: money(overtime),
        bonus_amount: money(bonus),
        attendance_deduction_amount: money(attendance),
        penalty_amount: money(penalty),
        gross_pay: money(grossR),
        social_security_base: money(ssBase),
        employee_ss: money(employeeSs),
        employer_ss: money(employerSs),
        advance_deduction_amount: money(advances),
        net_pay: money(net),
        day_value: money(dayValue),
        hour_value: money(hourValue),
        components: JSON.stringify(components),
        bank_name: employee.bank_name,
        bank_iban: employee.bank_iban,
        warnings,
      },
    };
  }

  /*
   * FR-HRM-016 — one entry per run, lines per employee branch.
   * ACC-ENT: the payroll is prepared and paid by the mother, so the
   * payables (net salaries, social security) are in the mother's book;
   * the advance installments go back to the employee branch's book
   * (where the advance was paid). The salaries expense goes to the
   * branch's book or stays in the mother's, as the CFO chose
   * (acc_settings.payroll_posting_mode). The posting service balances
   * the books through the current accounts.
   */
  private async postEntry(
    trx: Knex.Transaction,
    run: PayrollRun,
    lines: PayrollLineView[],
    actorUserId: string,
  ): Promise<string | null> {
    const byBranch = new Map<
      string,
      {
        expense: Decimal;
        ss: Decimal;
        advances: Decimal;
        net: Decimal;
        penalty: Decimal;
        tips: Decimal;
      }
    >();

    for (const line of lines) {
      const totals = byBranch.get(line.branch_id) ?? {
        expense: ZERO,
        ss: ZERO,
        advances: ZERO,
        net: ZERO,
        penalty: ZERO,
        tips: ZERO,
      };

      byBranch.set(line.branch_id, {
        expense: totals.expense.plus(line.gross_pay).plus(line.employer_ss),
        ss: totals.ss.plus(line.employee_ss).plus(line.employer_ss),
        advances: totals.advances.plus(line.advance_deduction_amount),
        net: totals.net.plus(line.net_pay),
        penalty: totals.penalty.plus(line.penalty_amount),
        tips: line.components
          .filter((component) => component.code === 'tips')
          .reduce((sum, component) => sum.plus(component.amount), totals.tips),
      });
    }

    const entryLines: {
      account_id: string;
      branch_id: string;
      debit?: string;
      credit?: string;
      description: string;
    }[] = [];
    const period = run.period_month.slice(0, 7);
    const settings = await this.fiscalService.getSettingsRow(trx);
    const motherId = await this.booksService.motherBranchId(trx);

    for (const [branchId, totals] of byBranch) {
      const expenseBook =
        settings.payroll_posting_mode === 'mother' ? motherId : branchId;

      /*
       * Penalties are income: the expense stays at the pre-penalty
       * amount and the penalty is credited to its own account.
       */
      const penaltyAccountId = totals.penalty.greaterThan(0)
        ? await this.mappingsService.findAccountId(
            'employee_penalty_income',
            expenseBook,
            trx,
          )
        : null;
      /*
       * FR-HRM-018 — the tips were collected from customers into tips
       * payable (POS), so paying them out clears that liability instead of
       * being a salaries expense. Without the mapping they stay in expense.
       */
      const tipsAccountId = totals.tips.greaterThan(0)
        ? await this.mappingsService.findAccountId(
            'tips_payable',
            branchId,
            trx,
          )
        : null;
      const tipsDebit = tipsAccountId ? totals.tips : ZERO;
      const expense = (
        penaltyAccountId ? totals.expense.plus(totals.penalty) : totals.expense
      ).minus(tipsDebit);

      if (tipsAccountId && tipsDebit.greaterThan(0)) {
        entryLines.push({
          account_id: tipsAccountId,
          branch_id: branchId,
          debit: money(tipsDebit),
          description: `Tips paid ${period}`,
        });
      }

      if (penaltyAccountId) {
        entryLines.push({
          account_id: penaltyAccountId,
          branch_id: branchId,
          credit: money(totals.penalty),
          description: `Employee penalties ${period}`,
        });
      }

      if (expense.greaterThan(0)) {
        entryLines.push({
          account_id: await this.mappingsService.resolveAccountId(
            'salaries_expense',
            expenseBook,
            trx,
          ),
          branch_id: branchId,
          debit: money(expense),
          description: `Salaries ${period}`,
        });
      }

      if (totals.ss.greaterThan(0)) {
        entryLines.push({
          account_id: await this.mappingsService.resolveAccountId(
            'social_security_payable',
            motherId,
            trx,
          ),
          branch_id: branchId,
          credit: money(totals.ss),
          description: `Social security ${period}`,
        });
      }

      if (totals.advances.greaterThan(0)) {
        entryLines.push({
          account_id: await this.mappingsService.resolveAccountId(
            'employee_advances',
            branchId,
            trx,
          ),
          branch_id: branchId,
          credit: money(totals.advances),
          description: `Advance installments ${period}`,
        });
      }

      if (totals.net.greaterThan(0)) {
        entryLines.push({
          account_id: await this.mappingsService.resolveAccountId(
            'salaries_payable',
            motherId,
            trx,
          ),
          branch_id: branchId,
          credit: money(totals.net),
          description: `Net salaries ${period}`,
        });
      }
    }

    if (entryLines.length < 2) return null;

    /*
     * Z1_GLUE: a single-branch restaurant (the only branch is the mother) may
     * post the run through a configurable rule (event hr.payroll, switch
     * posting_rules_enabled). X1_REMAINING: several branches use the same rule
     * per branch (groups); no matching rule = the fixed lines.
     */
    let byRule: Awaited<ReturnType<RulePostingService['tryPost']>> = null;

    if (byBranch.size === 1) {
      for (const [onlyBranchId, only] of byBranch) {
        if (onlyBranchId !== motherId) continue;

        byRule = await this.rulePosting.tryPost(
          trx,
          {
            event_key: 'hr.payroll',
            book_branch_id: motherId,
            entry_date: monthEnd(run.period_month),
            entry_type: 'payroll',
            description: `Payroll ${period}`,
            source_module: 'HRM',
            source_event_id: run.id,
            amounts: {
              expense: money(only.expense),
              social_security: money(only.ss),
              advances: money(only.advances),
              net: money(only.net),
              penalty: money(only.penalty),
              tips: money(only.tips),
            },
            line_branch_id: onlyBranchId,
          },
          actorUserId,
        );
      }
    } else if (byBranch.size > 1) {
      /*
       * X1_REMAINING: a run over several branches goes through the same rule,
       * one group per branch. The books of the keys mirror the fixed lines
       * above: expense / penalty income in the expense book of the branch,
       * social security and net salaries payable in the mother, advances and
       * tips payable in the branch.
       */
      const groups: RuleGroup[] = [];

      for (const [groupBranchId, group] of byBranch) {
        const expenseBook =
          settings.payroll_posting_mode === 'mother' ? motherId : groupBranchId;

        groups.push({
          amounts: {
            expense: money(group.expense),
            social_security: money(group.ss),
            advances: money(group.advances),
            net: money(group.net),
            penalty: money(group.penalty),
            tips: money(group.tips),
          },
          default_book_id: groupBranchId,
          line_branch_id: groupBranchId,
          key_books: {
            salaries_expense: expenseBook,
            employee_penalty_income: expenseBook,
            social_security_payable: motherId,
            salaries_payable: motherId,
            employee_advances: groupBranchId,
            tips_payable: groupBranchId,
          },
        });
      }

      byRule = await this.rulePosting.tryPostGroups(
        trx,
        {
          event_key: 'hr.payroll',
          rule_book_branch_id: motherId,
          entry_date: monthEnd(run.period_month),
          entry_type: 'payroll',
          description: `Payroll ${period}`,
          source_module: 'HRM',
          source_event_id: run.id,
          groups,
        },
        actorUserId,
      );
    }

    const entry =
      byRule ??
      (await this.postingService.postEntry(
        trx,
        {
          entry_date: monthEnd(run.period_month),
          entry_type: 'payroll',
          description: `Payroll ${period}`,
          source_module: 'HRM',
          source_event_id: run.id,
          /* ACC-FX: salaries are in the branch currency */
          amounts_in: 'branch_currency',
          lines: entryLines,
        },
        actorUserId,
      ));

    return entry.id;
  }

  private runParams(run: PayrollRun): Record<string, unknown> {
    return {
      period: run.period_month.slice(0, 7),
      employee_count: run.employee_count,
      total_net: new Decimal(run.total_net).toFixed(2),
      currency_code: run.currency_code,
    };
  }

  private async lockRun(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PayrollRun> {
    const run = await this.payrollRepository.findRun(id, trx);

    if (!run) {
      throw new NotFoundException({
        code: 'PAYROLL_RUN_NOT_FOUND',
        message: 'Payroll run was not found.',
      });
    }

    return run;
  }

  private invalidStatus(status: string, allowed: string[]): ConflictException {
    return new ConflictException({
      code: 'INVALID_PAYROLL_STATUS',
      message: `Not allowed while the payroll is ${status}.`,
      status,
      allowed_statuses: allowed,
    });
  }
}
