/*
 * Checklist item #8 — the employee account statement: payslips, advances
 * and money vouchers of one employee in one chronological sheet, with
 * two running balances.
 */
export type EmployeeStatementEntryType = 'payslip' | 'advance' | 'voucher';

export interface EmployeeStatementLine {
  date: string;
  type: EmployeeStatementEntryType;
  /* run period (payslip), request number (advance), voucher number */
  reference: string;
  description: string;
  /*
   * Effect on what the restaurant owes the employee (salary): payslip
   * net pay +, salary paid −.
   */
  salary_change: string;
  /*
   * Effect on what the employee owes the restaurant (advances): advance
   * given +, installments deducted / repaid −.
   */
  advance_change: string;
  salary_balance: string;
  advance_balance: string;
  /* the payslip breakdown (payslip lines only) */
  payslip?: {
    period_month: string;
    /* net pay first, then the breakdown that leads to it */
    net_pay: string;
    gross_pay: string;
    attendance_deduction: string;
    penalty: string;
    employee_social_security: string;
    advance_installment: string;
  };
  source_id: string;
}

export interface EmployeeStatementBalances {
  /* the restaurant owes the employee (positive) */
  salary_owed_to_employee: string;
  /* the employee owes the restaurant (positive) */
  advance_owed_by_employee: string;
}

export interface EmployeeStatement {
  employee: {
    id: string;
    employee_code: string;
    full_name: string;
    branch_id: string;
    employment_status: string;
    currency_code: string;
  };
  from: string | null;
  to: string;
  opening: EmployeeStatementBalances;
  lines: EmployeeStatementLine[];
  closing: EmployeeStatementBalances;
  totals: {
    net_salary: string;
    salary_paid: string;
    advances_given: string;
    advances_recovered: string;
  };
}
