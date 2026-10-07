import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { PayrollRepository } from './payroll.repository';
import type { EndOfServiceResult } from './payroll.types';

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

/*
 * Whole months between two dates (a month counts once the same day
 * number is reached).
 */
function fullMonths(from: string, to: string): number {
  const [y1, m1, d1] = from.split('-').map(Number);
  const [y2, m2, d2] = to.split('-').map(Number);

  return Math.max(0, (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0));
}

/*
 * FR-HRM-014 — end-of-service gratuity (calculation only, project
 * decision 2026-10-07):
 *   amount = (basis ÷ day_divisor) × days_per_year × years of service
 *   basis  = base salary (or + allowances, from the settings)
 *   years  = service days ÷ 365 (or whole years only)
 *   nothing below the minimum service months.
 */
@Injectable()
export class EndOfServiceService {
  constructor(private readonly payrollRepository: PayrollRepository) {}

  async calculate(
    employeeId: string,
    asOf: string | undefined,
    scope: DataScope,
  ): Promise<EndOfServiceResult> {
    const employee = await this.payrollRepository.findEosEmployee(employeeId);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    assertBranchInScope(scope, employee.branch_id);

    const endDate =
      asOf ??
      employee.termination_date ??
      new Date().toISOString().slice(0, 10);

    if (endDate < employee.hire_date) {
      throw new UnprocessableEntityException({
        code: 'INVALID_END_DATE',
        message: 'The calculation date is before the hire date.',
      });
    }

    const settings = await this.payrollRepository.getSettings();
    const allowances = await this.payrollRepository.findLatestAllowances(
      employee.id,
    );

    const serviceDays =
      Math.round(
        (Date.parse(`${endDate}T00:00:00Z`) -
          Date.parse(`${employee.hire_date}T00:00:00Z`)) /
          86400000,
      ) + 1;
    const serviceMonths = fullMonths(employee.hire_date, endDate);
    const serviceYears = new Decimal(serviceDays).dividedBy(365);
    const countedYears = settings.eos_prorate_partial_year
      ? serviceYears
      : serviceYears.floor();

    const base = new Decimal(employee.base_salary);
    const allowancesTotal = Object.values(allowances).reduce(
      (sum, value) => sum.plus(value),
      new Decimal(0),
    );
    const basisAmount =
      settings.eos_basis === 'base_plus_allowances'
        ? base.plus(allowancesTotal)
        : base;
    const dayValue = basisAmount.dividedBy(settings.day_divisor);
    const entitled = serviceMonths >= settings.eos_min_service_months;
    const amount = entitled
      ? dayValue.times(settings.eos_days_per_year).times(countedYears)
      : new Decimal(0);

    return {
      employee_id: employee.id,
      employee_code: employee.employee_code,
      full_name: employee.full_name,
      employment_status: employee.employment_status,
      hire_date: employee.hire_date,
      end_date: endDate,
      service_days: serviceDays,
      service_months: serviceMonths,
      service_years: serviceYears.toDecimalPlaces(4).toFixed(4),
      counted_years: countedYears.toDecimalPlaces(4).toFixed(4),
      basis: settings.eos_basis,
      base_salary: money(base),
      allowances: money(allowancesTotal),
      basis_amount: money(basisAmount),
      day_value: money(dayValue),
      days_per_year: new Decimal(settings.eos_days_per_year).toFixed(2),
      min_service_months: settings.eos_min_service_months,
      prorate_partial_year: settings.eos_prorate_partial_year,
      entitled,
      amount: money(amount),
      currency_code: employee.currency_code,
    };
  }
}
