import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { DatabaseService } from '../../../database/database.service';

import type { EmployeeStatementQueryDto } from './dto/employee-statement-query.dto';
import { PayrollRepository } from './payroll.repository';
import type {
  EmployeeStatement,
  EmployeeStatementBalances,
  EmployeeStatementLine,
} from './employee-statement.types';

const APP = 'app';
const DP = 4;

function fmt(value: Decimal): string {
  return value.toFixed(DP);
}

interface Event {
  date: string;
  /* tie-break inside one day */
  order: number;
  type: EmployeeStatementLine['type'];
  reference: string;
  description: string;
  salary: Decimal;
  advance: Decimal;
  payslip?: EmployeeStatementLine['payslip'];
  source_id: string;
}

interface PayslipRow {
  id: string;
  period_month: string;
  event_date: string;
  gross_pay: string;
  attendance_deduction_amount: string;
  penalty_amount: string;
  employee_ss: string;
  advance_deduction_amount: string;
  net_pay: string;
}

interface AdvanceRow {
  id: string;
  request_number: string;
  event_date: string;
  amount: string;
  reason: string;
}

interface VoucherRow {
  id: string;
  voucher_number: string;
  kind: 'receipt' | 'payment';
  event_date: string;
  amount: string;
  description: string | null;
  counter_key: string | null;
}

/*
 * Checklist item #8 — employee account statement. Read-only; built from
 * the posted payslips, the disbursed advances and the receipt / payment
 * vouchers made to the employee.
 */
@Injectable()
export class EmployeeStatementService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly payrollRepository: PayrollRepository,
  ) {}

  async getStatement(
    employeeId: string,
    query: EmployeeStatementQueryDto,
    scope: DataScope,
  ): Promise<EmployeeStatement> {
    const employee = await this.payrollRepository.findEosEmployee(employeeId);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    assertBranchInScope(scope, employee.branch_id);

    return this.build(employee, query);
  }

  /*
   * The logged-in employee's own statement.
   */
  async getMyStatement(
    userId: string,
    query: EmployeeStatementQueryDto,
  ): Promise<EmployeeStatement> {
    const link = await this.payrollRepository.findEmployeeByUser(userId);

    if (!link) {
      throw new NotFoundException({
        code: 'EMPLOYEE_PROFILE_NOT_FOUND',
        message: 'Your user is not linked to an employee.',
      });
    }

    const employee = await this.payrollRepository.findEosEmployee(link.id);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    return this.build(employee, query);
  }

  private async build(
    employee: {
      id: string;
      employee_code: string;
      full_name: string;
      branch_id: string;
      employment_status: string;
      currency_code: string;
    },
    query: EmployeeStatementQueryDto,
  ): Promise<EmployeeStatement> {
    if (query.from && query.to && query.from > query.to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: '`from` must be on or before `to`.',
      });
    }

    const to = query.to ?? new Date().toISOString().slice(0, 10);
    const events = (await this.events(employee.id)).filter(
      (event) => event.date <= to,
    );

    events.sort((a, b) =>
      a.date === b.date ? a.order - b.order : a.date.localeCompare(b.date),
    );

    let salary = new Decimal(0);
    let advance = new Decimal(0);
    let opening: EmployeeStatementBalances = {
      salary_owed_to_employee: fmt(salary),
      advance_owed_by_employee: fmt(advance),
    };
    const lines: EmployeeStatementLine[] = [];
    let netSalary = new Decimal(0);
    let salaryPaid = new Decimal(0);
    let advancesGiven = new Decimal(0);
    let advancesRecovered = new Decimal(0);

    for (const event of events) {
      salary = salary.plus(event.salary);
      advance = advance.plus(event.advance);

      if (query.from && event.date < query.from) {
        opening = {
          salary_owed_to_employee: fmt(salary),
          advance_owed_by_employee: fmt(advance),
        };
        continue;
      }

      if (event.salary.gt(0)) {
        netSalary = netSalary.plus(event.salary);
      }
      if (event.salary.lt(0)) {
        salaryPaid = salaryPaid.minus(event.salary);
      }
      if (event.advance.gt(0)) {
        advancesGiven = advancesGiven.plus(event.advance);
      }
      if (event.advance.lt(0)) {
        advancesRecovered = advancesRecovered.minus(event.advance);
      }

      lines.push({
        date: event.date,
        type: event.type,
        reference: event.reference,
        description: event.description,
        salary_change: fmt(event.salary),
        advance_change: fmt(event.advance),
        salary_balance: fmt(salary),
        advance_balance: fmt(advance),
        payslip: event.payslip,
        source_id: event.source_id,
      });
    }

    return {
      employee: {
        id: employee.id,
        employee_code: employee.employee_code,
        full_name: employee.full_name,
        branch_id: employee.branch_id,
        employment_status: employee.employment_status,
        currency_code: employee.currency_code,
      },
      from: query.from ?? null,
      to,
      opening,
      lines,
      closing: {
        salary_owed_to_employee: fmt(salary),
        advance_owed_by_employee: fmt(advance),
      },
      totals: {
        net_salary: fmt(netSalary),
        salary_paid: fmt(salaryPaid),
        advances_given: fmt(advancesGiven),
        advances_recovered: fmt(advancesRecovered),
      },
    };
  }

  private async events(employeeId: string): Promise<Event[]> {
    const knex = this.databaseService.getConnection();

    const [payslips, advances, vouchers] = await Promise.all([
      knex.raw<{ rows: PayslipRow[] }>(
        `SELECT l.id,
                r.period_month::text AS period_month,
                COALESCE(r.approved_at::date, r.period_month)::text AS event_date,
                l.gross_pay::text,
                l.attendance_deduction_amount::text,
                l.penalty_amount::text,
                l.employee_ss::text,
                l.advance_deduction_amount::text,
                l.net_pay::text
           FROM ${APP}.hr_payroll_lines l
           JOIN ${APP}.hr_payroll_runs r ON r.id = l.payroll_run_id
          WHERE l.employee_id = ? AND r.status = 'posted'`,
        [employeeId],
      ),
      knex.raw<{ rows: AdvanceRow[] }>(
        `SELECT id, request_number, disbursed_at::date::text AS event_date,
                amount::text, reason
           FROM ${APP}.adv_advance_requests
          WHERE employee_id = ? AND disbursed_at IS NOT NULL`,
        [employeeId],
      ),
      knex.raw<{ rows: VoucherRow[] }>(
        `SELECT v.id, v.voucher_number, v.kind, v.voucher_date::text AS event_date,
                v.amount::text, v.description, a.system_key AS counter_key
           FROM ${APP}.acc_cash_vouchers v
           JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
           JOIN ${APP}.acc_accounts a ON a.id = v.counter_account_id
          WHERE v.party_type = 'employee' AND v.party_id = ?
            AND je.status <> 'reversed'`,
        [employeeId],
      ),
    ]);

    const events: Event[] = [];

    for (const row of payslips.rows) {
      events.push({
        date: row.event_date,
        order: 1,
        type: 'payslip',
        reference: row.period_month.slice(0, 7),
        description: 'Payslip',
        salary: new Decimal(row.net_pay),
        /* the installment recovered by the payroll */
        advance: new Decimal(row.advance_deduction_amount).negated(),
        payslip: {
          period_month: row.period_month,
          net_pay: fmt(new Decimal(row.net_pay)),
          gross_pay: fmt(new Decimal(row.gross_pay)),
          attendance_deduction: fmt(
            new Decimal(row.attendance_deduction_amount),
          ),
          penalty: fmt(new Decimal(row.penalty_amount)),
          employee_social_security: fmt(new Decimal(row.employee_ss)),
          advance_installment: fmt(new Decimal(row.advance_deduction_amount)),
        },
        source_id: row.id,
      });
    }

    for (const row of advances.rows) {
      events.push({
        date: row.event_date,
        order: 0,
        type: 'advance',
        reference: row.request_number,
        description: row.reason,
        salary: new Decimal(0),
        advance: new Decimal(row.amount),
        source_id: row.id,
      });
    }

    for (const row of vouchers.rows) {
      const amount = new Decimal(row.amount);
      const isSalary = row.counter_key === 'salaries_payable';
      /* payment = money out of the restaurant */
      const signed = row.kind === 'payment' ? amount : amount.negated();

      events.push({
        date: row.event_date,
        order: 2,
        type: 'voucher',
        reference: row.voucher_number,
        description:
          row.description ??
          `${row.kind === 'payment' ? 'Payment' : 'Receipt'} — ${
            isSalary ? 'salary' : 'advance'
          }`,
        /* salary paid reduces what we owe; an advance paid increases
           what the employee owes */
        salary: isSalary ? signed.negated() : new Decimal(0),
        advance: isSalary ? new Decimal(0) : signed,
        source_id: row.id,
      });
    }

    return events;
  }
}
