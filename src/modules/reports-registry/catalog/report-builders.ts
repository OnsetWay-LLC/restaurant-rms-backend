import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type {
  PrintCell,
  PrintColumn,
  PrintColumnType,
} from '../print/report-print.types';

/*
 * SQL builders of the reports that had no endpoint yet (A9 RPT-021..025).
 * Every builder reads the existing tables only (no new data), applies the
 * caller's branch scope and returns one printable dataset.
 */

export type BuilderKey =
  | 'pos.sales_by_item'
  | 'pos.sales_by_category'
  | 'pos.sales_by_hour'
  | 'pos.discounts'
  | 'pos.payment_methods'
  | 'pos.shift_handover'
  | 'hr.headcount'
  | 'hr.turnover'
  | 'hr.leave_balance'
  | 'hr.department_payroll'
  | 'rcp.margin'
  | 'inv.valuation'
  | 'inv.aging'
  | 'inv.consumption';

export interface ReportParams {
  date_from?: string;
  date_to?: string;
  as_of?: string;
  branch_id?: string;
  channel?: string;
  payment_method?: string;
  warehouse_id?: string;
  year?: number;
}

export interface ReportDataset {
  columns: PrintColumn[];
  rows: Record<string, PrintCell>[];
  totals: Record<string, PrintCell> | null;
  note: string | null;
}

export interface BuilderContext {
  db: Knex;
  params: ReportParams;
  scope: DataScope;
  lang: 'ar' | 'en';
  timezone: string;
}

type Builder = (ctx: BuilderContext) => Promise<ReportDataset>;

interface Sql {
  where: string;
  binds: unknown[];
}

type SqlRow = Record<string, string | number | null>;

function col(
  lang: 'ar' | 'en',
  key: string,
  ar: string,
  en: string,
  type?: PrintColumnType,
): PrintColumn {
  return { key, label: lang === 'ar' ? ar : en, type };
}

/* "AND column ..." from the branch scope and the optional branch filter */
function branchClause(
  column: string,
  ctx: BuilderContext,
  binds: unknown[],
): string {
  const { scope, params } = ctx;

  if (params.branch_id) {
    assertBranchInScope(scope, params.branch_id);
    binds.push(params.branch_id);

    return ` AND ${column} = ?`;
  }

  if (!scope.all_branches) {
    if (scope.branch_ids.length === 0) return ' AND false';

    binds.push(...scope.branch_ids);

    return ` AND ${column} IN (${scope.branch_ids.map(() => '?').join(',')})`;
  }

  if (scope.excluded_branch_ids.length > 0) {
    binds.push(...scope.excluded_branch_ids);

    return ` AND (${column} IS NULL OR ${column} NOT IN (${scope.excluded_branch_ids.map(() => '?').join(',')}))`;
  }

  return '';
}

async function query(
  db: Knex,
  sql: string,
  binds: unknown[],
): Promise<SqlRow[]> {
  const result = await db.raw<{ rows: SqlRow[] }>(
    sql,
    binds as Knex.RawBinding[],
  );

  return result.rows;
}

function sum(rows: SqlRow[], key: string): string {
  return rows
    .reduce((acc, row) => acc.plus(new Decimal(row[key] ?? 0)), new Decimal(0))
    .toFixed(4);
}

function sumInt(rows: SqlRow[], key: string): number {
  return rows.reduce((acc, row) => acc + Number(row[key] ?? 0), 0);
}

const APP = 'app.';

/* invoiced POS lines in the period (refunded invoices are left out) */
function posBase(ctx: BuilderContext): Sql {
  const binds: unknown[] = [ctx.params.date_from, ctx.params.date_to];
  let where = `i.status = 'issued' AND i.business_date BETWEEN ?::date AND ?::date AND l.status = 'active'`;

  where += branchClause('i.branch_id', ctx, binds);

  if (ctx.params.channel) {
    where += ' AND o.order_type = ?';
    binds.push(ctx.params.channel);
  }

  if (ctx.params.payment_method) {
    where += ` AND EXISTS (SELECT 1 FROM ${APP}pos_payments p WHERE p.order_id = o.id AND p.method = ? AND p.status = 'completed')`;
    binds.push(ctx.params.payment_method);
  }

  return { where, binds };
}

const POS_FROM = `FROM ${APP}pos_invoices i
  JOIN ${APP}pos_orders o ON o.id = i.order_id
  JOIN ${APP}pos_order_lines l ON l.order_id = o.id`;
const GROSS = '(l.quantity * (l.unit_price + l.modifiers_total))';

const salesByItem: Builder = async (ctx) => {
  const base = posBase(ctx);
  const rows = await query(
    ctx.db,
    `SELECT l.item_id, max(l.name) AS name, max(l.sku) AS sku,
            sum(l.quantity) AS qty, sum(${GROSS}) AS gross,
            sum(l.discount_amount) AS discount,
            sum(${GROSS} - l.discount_amount) AS net
       ${POS_FROM}
      WHERE ${base.where}
      GROUP BY l.item_id
      ORDER BY net DESC, name`,
    base.binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'name', 'الصنف', 'Item'),
      col(lang, 'sku', 'الرمز', 'SKU'),
      col(lang, 'qty', 'الكمية', 'Qty', 'number'),
      col(lang, 'gross', 'الإجمالي', 'Gross', 'money'),
      col(lang, 'discount', 'الخصم', 'Discount', 'money'),
      col(lang, 'net', 'الصافي', 'Net', 'money'),
    ],
    rows,
    totals: {
      qty: sum(rows, 'qty'),
      gross: sum(rows, 'gross'),
      discount: sum(rows, 'discount'),
      net: sum(rows, 'net'),
    },
    note:
      lang === 'ar'
        ? 'الصافي = الكمية × (السعر + الإضافات) − خصم السطر، قبل الضريبة ورسوم الخدمة.'
        : 'Net = qty x (price + modifiers) - line discount, before tax and service charge.',
  };
};

const salesByCategory: Builder = async (ctx) => {
  const base = posBase(ctx);
  const rows = await query(
    ctx.db,
    `SELECT coalesce(c.name, '-') AS category, sum(l.quantity) AS qty,
            sum(${GROSS}) AS gross, sum(l.discount_amount) AS discount,
            sum(${GROSS} - l.discount_amount) AS net
       ${POS_FROM}
       LEFT JOIN ${APP}mnu_items it ON it.id = l.item_id
       LEFT JOIN ${APP}mnu_categories c ON c.id = it.category_id
      WHERE ${base.where}
      GROUP BY c.name
      ORDER BY net DESC`,
    base.binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'category', 'الفئة', 'Category'),
      col(lang, 'qty', 'الكمية', 'Qty', 'number'),
      col(lang, 'gross', 'الإجمالي', 'Gross', 'money'),
      col(lang, 'discount', 'الخصم', 'Discount', 'money'),
      col(lang, 'net', 'الصافي', 'Net', 'money'),
    ],
    rows,
    totals: {
      qty: sum(rows, 'qty'),
      gross: sum(rows, 'gross'),
      discount: sum(rows, 'discount'),
      net: sum(rows, 'net'),
    },
    note:
      lang === 'ar'
        ? 'الفئة حسب الفئة الحالية للصنف في المنيو.'
        : 'Category = the current menu category of the item.',
  };
};

const salesByHour: Builder = async (ctx) => {
  const binds: unknown[] = [
    ctx.timezone,
    ctx.params.date_from,
    ctx.params.date_to,
  ];
  let where = `i.status = 'issued' AND i.business_date BETWEEN ?::date AND ?::date`;

  where += branchClause('i.branch_id', ctx, binds);

  if (ctx.params.channel) {
    where += ' AND o.order_type = ?';
    binds.push(ctx.params.channel);
  }

  if (ctx.params.payment_method) {
    where += ` AND EXISTS (SELECT 1 FROM ${APP}pos_payments p WHERE p.order_id = o.id AND p.method = ? AND p.status = 'completed')`;
    binds.push(ctx.params.payment_method);
  }

  const rows = await query(
    ctx.db,
    `SELECT EXTRACT(HOUR FROM (i.issued_at AT TIME ZONE ?))::int AS hour,
            count(*) AS invoices, sum(i.subtotal - i.discount_total) AS net,
            sum(i.grand_total) AS total
       FROM ${APP}pos_invoices i JOIN ${APP}pos_orders o ON o.id = i.order_id
      WHERE ${where}
      GROUP BY 1 ORDER BY 1`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'hour', 'الساعة', 'Hour', 'integer'),
      col(lang, 'invoices', 'عدد الفواتير', 'Invoices', 'integer'),
      col(lang, 'net', 'الصافي', 'Net', 'money'),
      col(lang, 'total', 'الإجمالي مع الضريبة', 'Total', 'money'),
    ],
    rows,
    totals: {
      invoices: sumInt(rows, 'invoices'),
      net: sum(rows, 'net'),
      total: sum(rows, 'total'),
    },
    note:
      lang === 'ar'
        ? 'الساعة بتوقيت المطعم وقت إصدار الفاتورة.'
        : 'Hour in the restaurant time zone at invoice issue time.',
  };
};

const discounts: Builder = async (ctx) => {
  const binds: unknown[] = [ctx.params.date_from, ctx.params.date_to];
  let where = `d.status = 'active' AND o.business_date BETWEEN ?::date AND ?::date`;

  where += branchClause('o.branch_id', ctx, binds);

  if (ctx.params.channel) {
    where += ' AND o.order_type = ?';
    binds.push(ctx.params.channel);
  }

  const rows = await query(
    ctx.db,
    `SELECT d.source, d.kind, coalesce(d.reason_code, '-') AS reason_code,
            count(*) AS discounts, sum(d.amount) AS amount
       FROM ${APP}pos_order_discounts d JOIN ${APP}pos_orders o ON o.id = d.order_id
      WHERE ${where}
      GROUP BY d.source, d.kind, d.reason_code
      ORDER BY amount DESC`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'source', 'المصدر', 'Source'),
      col(lang, 'kind', 'النوع', 'Kind'),
      col(lang, 'reason_code', 'رمز السبب', 'Reason'),
      col(lang, 'discounts', 'العدد', 'Count', 'integer'),
      col(lang, 'amount', 'المبلغ', 'Amount', 'money'),
    ],
    rows,
    totals: {
      discounts: sumInt(rows, 'discounts'),
      amount: sum(rows, 'amount'),
    },
    note:
      lang === 'ar'
        ? 'الخصومات الفعّالة على الطلبات (يدوي، عروض، VIP، ضيافة).'
        : 'Active order discounts (manual, promotion, VIP, comp).',
  };
};

const paymentMethods: Builder = async (ctx) => {
  const binds: unknown[] = [ctx.params.date_from, ctx.params.date_to];
  let where = `p.status = 'completed' AND o.business_date BETWEEN ?::date AND ?::date`;

  where += branchClause('p.branch_id', ctx, binds);

  if (ctx.params.channel) {
    where += ' AND o.order_type = ?';
    binds.push(ctx.params.channel);
  }

  if (ctx.params.payment_method) {
    where += ' AND p.method = ?';
    binds.push(ctx.params.payment_method);
  }

  const rows = await query(
    ctx.db,
    `SELECT p.method, count(*) AS payments, sum(p.amount) AS amount, sum(p.tip_amount) AS tips
       FROM ${APP}pos_payments p JOIN ${APP}pos_orders o ON o.id = p.order_id
      WHERE ${where}
      GROUP BY p.method ORDER BY amount DESC`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'method', 'طريقة الدفع', 'Method'),
      col(lang, 'payments', 'عدد الدفعات', 'Payments', 'integer'),
      col(lang, 'amount', 'المبلغ', 'Amount', 'money'),
      col(lang, 'tips', 'البقشيش', 'Tips', 'money'),
    ],
    rows,
    totals: {
      payments: sumInt(rows, 'payments'),
      amount: sum(rows, 'amount'),
      tips: sum(rows, 'tips'),
    },
    note: null,
  };
};

const shiftHandover: Builder = async (ctx) => {
  const binds: unknown[] = [ctx.params.date_from, ctx.params.date_to];
  let where = `h.handover_at >= ?::date AND h.handover_at < (?::date + 1)`;

  where += branchClause('h.branch_id', ctx, binds);

  const rows = await query(
    ctx.db,
    `SELECT h.handover_at, b.name AS branch, hb.full_name AS handed_by, rb.full_name AS received_by,
            h.counted_amount, h.amount AS handed_amount,
            (h.counted_amount - h.amount) AS difference,
            v.expected_amount, v.variance_amount, h.status,
            coalesce(h.difference_reason, '') AS difference_reason
       FROM ${APP}ses_cash_handovers h
       JOIN ${APP}branches b ON b.id = h.branch_id
       JOIN ${APP}sec_users hb ON hb.id = h.handed_by
       JOIN ${APP}sec_users rb ON rb.id = h.received_by
       LEFT JOIN ${APP}ses_variances v ON v.cash_session_id = h.cash_session_id
      WHERE ${where}
      ORDER BY h.handover_at`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'handover_at', 'وقت التسليم', 'Handover time', 'datetime'),
      col(lang, 'branch', 'الفرع', 'Branch'),
      col(lang, 'handed_by', 'سلّم', 'Handed by'),
      col(lang, 'received_by', 'استلم', 'Received by'),
      col(lang, 'expected_amount', 'المتوقع', 'Expected', 'money'),
      col(lang, 'counted_amount', 'المعدود', 'Counted', 'money'),
      col(lang, 'handed_amount', 'المسلَّم', 'Handed over', 'money'),
      col(lang, 'variance_amount', 'فرق الجلسة', 'Session variance', 'money'),
      col(lang, 'status', 'الحالة', 'Status'),
      col(lang, 'difference_reason', 'سبب الفرق', 'Difference reason'),
    ],
    rows,
    totals: {
      counted_amount: sum(rows, 'counted_amount'),
      handed_amount: sum(rows, 'handed_amount'),
      variance_amount: sum(rows, 'variance_amount'),
    },
    note:
      lang === 'ar'
        ? 'تسليم النقد بين الورديات / إغلاق اليوم مع الفرق المعتمد.'
        : 'Cash handovers between shifts / at day close with the approved variance.',
  };
};

/* ------------------------------ HR -------------------------------- */

const headcount: Builder = async (ctx) => {
  const asOf = ctx.params.as_of;
  const binds: unknown[] = [asOf, asOf];
  let where = `e.hire_date <= ?::date AND (e.termination_date IS NULL OR e.termination_date > ?::date)`;

  where += branchClause('e.branch_id', ctx, binds);

  const rows = await query(
    ctx.db,
    `SELECT coalesce(b.name, '-') AS branch, coalesce(d.name, '-') AS department, count(*) AS headcount
       FROM ${APP}hr_employees e
       LEFT JOIN ${APP}branches b ON b.id = e.branch_id
       LEFT JOIN ${APP}hr_positions p ON p.id = e.position_id
       LEFT JOIN ${APP}org_departments d ON d.id = p.department_id
      WHERE ${where}
      GROUP BY b.name, d.name
      ORDER BY b.name, d.name`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'branch', 'الفرع', 'Branch'),
      col(lang, 'department', 'القسم', 'Department'),
      col(lang, 'headcount', 'عدد الموظفين', 'Headcount', 'integer'),
    ],
    rows,
    totals: { headcount: sumInt(rows, 'headcount') },
    note:
      lang === 'ar'
        ? 'الموظفون المعيّنون في التاريخ المحدد وغير المنتهية خدمتهم.'
        : 'Employees hired on or before the date and not terminated by it.',
  };
};

const turnover: Builder = async (ctx) => {
  const from = ctx.params.date_from;
  const to = ctx.params.date_to;
  const binds: unknown[] = [from, from, from, to, from, to, to, to];
  const scopeSql = branchClause('e.branch_id', ctx, binds);
  const rows = await query(
    ctx.db,
    `SELECT coalesce(b.name, '-') AS branch,
            count(*) FILTER (WHERE e.hire_date < ?::date AND (e.termination_date IS NULL OR e.termination_date >= ?::date)) AS opening,
            count(*) FILTER (WHERE e.hire_date BETWEEN ?::date AND ?::date) AS hires,
            count(*) FILTER (WHERE e.termination_date BETWEEN ?::date AND ?::date) AS terminations,
            count(*) FILTER (WHERE e.hire_date <= ?::date AND (e.termination_date IS NULL OR e.termination_date > ?::date)) AS closing
       FROM ${APP}hr_employees e LEFT JOIN ${APP}branches b ON b.id = e.branch_id
      WHERE true${scopeSql}
      GROUP BY b.name ORDER BY b.name`,
    binds,
  );
  const lang = ctx.lang;
  const withRate = rows.map((row) => {
    const average = (Number(row.opening) + Number(row.closing)) / 2;

    return {
      ...row,
      rate:
        average > 0
          ? new Decimal(Number(row.terminations))
              .div(average)
              .times(100)
              .toFixed(2)
          : '0.00',
    };
  });
  const opening = sumInt(rows, 'opening');
  const closing = sumInt(rows, 'closing');
  const terms = sumInt(rows, 'terminations');
  const avg = (opening + closing) / 2;

  return {
    columns: [
      col(lang, 'branch', 'الفرع', 'Branch'),
      col(lang, 'opening', 'أول الفترة', 'Opening', 'integer'),
      col(lang, 'hires', 'التعيينات', 'Hires', 'integer'),
      col(lang, 'terminations', 'إنهاء الخدمة', 'Terminations', 'integer'),
      col(lang, 'closing', 'آخر الفترة', 'Closing', 'integer'),
      col(lang, 'rate', 'معدل الدوران', 'Turnover rate', 'percent'),
    ],
    rows: withRate,
    totals: {
      opening,
      hires: sumInt(rows, 'hires'),
      terminations: terms,
      closing,
      rate:
        avg > 0 ? new Decimal(terms).div(avg).times(100).toFixed(2) : '0.00',
    },
    note:
      lang === 'ar'
        ? 'معدل الدوران = إنهاءات الخدمة ÷ متوسط (أول الفترة وآخرها) × 100.'
        : 'Turnover rate = terminations / average of opening and closing headcount x 100.',
  };
};

const leaveBalance: Builder = async (ctx) => {
  const year = ctx.params.year ?? new Date().getFullYear();
  const binds: unknown[] = [year];
  let where = 'e.year = ?';

  where += branchClause('emp.branch_id', ctx, binds);

  const rows = await query(
    ctx.db,
    `SELECT emp.employee_code, emp.full_name, coalesce(b.name, '-') AS branch, t.name AS leave_type,
            e.allocated_days, e.used_days, (e.allocated_days - e.used_days) AS remaining
       FROM ${APP}att_leave_entitlements e
       JOIN ${APP}hr_employees emp ON emp.id = e.employee_id
       JOIN ${APP}att_leave_types t ON t.id = e.leave_type_id
       LEFT JOIN ${APP}branches b ON b.id = emp.branch_id
      WHERE ${where}
      ORDER BY emp.employee_code, t.sort_order`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'employee_code', 'رقم الموظف', 'Employee no.'),
      col(lang, 'full_name', 'الاسم', 'Name'),
      col(lang, 'branch', 'الفرع', 'Branch'),
      col(lang, 'leave_type', 'نوع الإجازة', 'Leave type'),
      col(lang, 'allocated_days', 'المخصص', 'Allocated', 'number'),
      col(lang, 'used_days', 'المستخدم', 'Used', 'number'),
      col(lang, 'remaining', 'المتبقي', 'Remaining', 'number'),
    ],
    rows,
    totals: {
      allocated_days: sum(rows, 'allocated_days'),
      used_days: sum(rows, 'used_days'),
      remaining: sum(rows, 'remaining'),
    },
    note:
      lang === 'ar'
        ? `أرصدة سنة ${String(year)}.`
        : `Balances of year ${String(year)}.`,
  };
};

const departmentPayroll: Builder = async (ctx) => {
  const binds: unknown[] = [ctx.params.date_from, ctx.params.date_to];
  let where = `r.status = 'posted' AND r.period_month BETWEEN ?::date AND ?::date`;

  where += branchClause('l.branch_id', ctx, binds);

  const rows = await query(
    ctx.db,
    `SELECT coalesce(b.name, '-') AS branch, coalesce(d.name, '-') AS department,
            count(DISTINCT l.employee_id) AS employees, sum(l.gross_pay) AS gross,
            sum(l.employee_ss) AS employee_ss, sum(l.employer_ss) AS employer_ss,
            sum(l.net_pay) AS net
       FROM ${APP}hr_payroll_lines l
       JOIN ${APP}hr_payroll_runs r ON r.id = l.payroll_run_id
       JOIN ${APP}hr_employees e ON e.id = l.employee_id
       LEFT JOIN ${APP}hr_positions p ON p.id = e.position_id
       LEFT JOIN ${APP}org_departments d ON d.id = p.department_id
       LEFT JOIN ${APP}branches b ON b.id = l.branch_id
      WHERE ${where}
      GROUP BY b.name, d.name
      ORDER BY b.name, d.name`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'branch', 'الفرع', 'Branch'),
      col(lang, 'department', 'القسم', 'Department'),
      col(lang, 'employees', 'الموظفون', 'Employees', 'integer'),
      col(lang, 'gross', 'الإجمالي', 'Gross', 'money'),
      col(lang, 'employee_ss', 'ضمان الموظف', 'Employee SS', 'money'),
      col(lang, 'employer_ss', 'ضمان الشركة', 'Employer SS', 'money'),
      col(lang, 'net', 'الصافي', 'Net', 'money'),
    ],
    rows,
    totals: {
      employees: sumInt(rows, 'employees'),
      gross: sum(rows, 'gross'),
      employee_ss: sum(rows, 'employee_ss'),
      employer_ss: sum(rows, 'employer_ss'),
      net: sum(rows, 'net'),
    },
    note:
      lang === 'ar'
        ? 'مسيّرات الرواتب المرحّلة فقط، موزعة على قسم الموظف الحالي.'
        : 'Posted payroll runs only, grouped by the employee current department.',
  };
};

/* ---------------------- recipes / inventory ------------------------ */

const recipeMargin: Builder = async (ctx) => {
  const asOf = ctx.params.as_of;
  const binds: unknown[] = [asOf];
  let where = `r.recipe_type = 'menu' AND r.status = 'active'`;

  where += branchClause('it.branch_id', ctx, binds);

  const rows = await query(
    ctx.db,
    `SELECT coalesce(c.name, '-') AS category, it.name AS item, it.base_price AS price,
            s.cost_per_unit AS cost, (it.base_price - s.cost_per_unit) AS margin,
            CASE WHEN it.base_price > 0 THEN round((it.base_price - s.cost_per_unit) / it.base_price * 100, 2) END AS margin_pct,
            CASE WHEN s.cost_complete THEN 'yes' ELSE 'no' END AS cost_complete
       FROM ${APP}rcp_recipes r
       JOIN ${APP}mnu_items it ON it.id = r.menu_item_id
       LEFT JOIN ${APP}mnu_categories c ON c.id = it.category_id
       JOIN LATERAL (
         SELECT cost_per_unit, cost_complete FROM ${APP}rcp_cost_snapshots x
          WHERE x.recipe_id = r.id AND x.computed_at < (?::date + 1)
          ORDER BY x.computed_at DESC LIMIT 1) s ON true
      WHERE ${where}
      ORDER BY c.name, margin_pct NULLS LAST`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'category', 'الفئة', 'Category'),
      col(lang, 'item', 'الصنف', 'Item'),
      col(lang, 'price', 'سعر البيع', 'Price', 'money'),
      col(lang, 'cost', 'التكلفة', 'Cost', 'money'),
      col(lang, 'margin', 'الهامش', 'Margin', 'money'),
      col(lang, 'margin_pct', 'نسبة الهامش', 'Margin %', 'percent'),
      col(lang, 'cost_complete', 'تكلفة كاملة', 'Cost complete'),
    ],
    rows,
    totals: null,
    note:
      lang === 'ar'
        ? 'آخر لقطة تكلفة حتى التاريخ، السعر الأساسي للمنيو قبل الضريبة.'
        : 'Latest cost snapshot up to the date; menu base price before tax.',
  };
};

function stockBase(ctx: BuilderContext): Sql {
  const binds: unknown[] = [ctx.params.as_of];
  let where = 'm.created_at < (?::date + 1)';

  where += branchClause('m.branch_id', ctx, binds);

  if (ctx.params.warehouse_id) {
    where += ' AND m.warehouse_id = ?';
    binds.push(ctx.params.warehouse_id);
  }

  return { where, binds };
}

const valuation: Builder = async (ctx) => {
  const base = stockBase(ctx);
  const rows = await query(
    ctx.db,
    `SELECT w.code AS warehouse, i.sku, i.name, u.code AS uom,
            sum(m.qty_signed) AS qty, i.moving_avg_cost AS unit_cost,
            (sum(m.qty_signed) * i.moving_avg_cost) AS value
       FROM ${APP}inv_stock_movements m
       JOIN ${APP}inv_items i ON i.id = m.item_id
       JOIN ${APP}warehouses w ON w.id = m.warehouse_id
       JOIN ${APP}uom_units u ON u.id = i.base_uom_id
      WHERE ${base.where}
      GROUP BY w.code, i.id, u.code
      HAVING sum(m.qty_signed) <> 0
      ORDER BY w.code, i.name`,
    base.binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'warehouse', 'المستودع', 'Warehouse'),
      col(lang, 'sku', 'الرمز', 'SKU'),
      col(lang, 'name', 'الصنف', 'Item'),
      col(lang, 'uom', 'الوحدة', 'Unit'),
      col(lang, 'qty', 'الكمية', 'Qty', 'number'),
      col(lang, 'unit_cost', 'تكلفة الوحدة', 'Unit cost', 'money'),
      col(lang, 'value', 'القيمة', 'Value', 'money'),
    ],
    rows,
    totals: { value: sum(rows, 'value') },
    note:
      lang === 'ar'
        ? 'الكمية بأي تاريخ من سجل الحركات، والقيمة بمتوسط التكلفة الحالي للصنف.'
        : 'Quantity as of the date from the movement ledger; value at the current moving average cost.',
  };
};

const aging: Builder = async (ctx) => {
  const base = stockBase(ctx);
  const rows = await query(
    ctx.db,
    `WITH stock AS (
       SELECT m.warehouse_id, m.item_id, sum(m.qty_signed) AS qty,
              max(m.created_at) FILTER (WHERE m.movement_type = 'receive' AND m.qty_signed > 0) AS last_receipt
         FROM ${APP}inv_stock_movements m
        WHERE ${base.where}
        GROUP BY m.warehouse_id, m.item_id
       HAVING sum(m.qty_signed) > 0)
     SELECT w.code AS warehouse, i.sku, i.name, s.qty, s.last_receipt::date AS last_receipt,
            CASE WHEN s.last_receipt IS NULL THEN NULL ELSE (?::date - s.last_receipt::date) END AS days,
            (s.qty * i.moving_avg_cost) AS value
       FROM stock s
       JOIN ${APP}inv_items i ON i.id = s.item_id
       JOIN ${APP}warehouses w ON w.id = s.warehouse_id
      ORDER BY days DESC NULLS FIRST, w.code, i.name`,
    [...base.binds, ctx.params.as_of],
  );

  const lang = ctx.lang;
  const bucket = (days: number | null): string => {
    if (days === null) return lang === 'ar' ? 'بلا استلام' : 'No receipt';
    if (days <= 30) return '0-30';
    if (days <= 60) return '31-60';
    if (days <= 90) return '61-90';

    return '90+';
  };
  const out = rows.map((row) => ({
    ...row,
    bucket: bucket(row.days === null ? null : Number(row.days)),
  }));

  return {
    columns: [
      col(lang, 'warehouse', 'المستودع', 'Warehouse'),
      col(lang, 'sku', 'الرمز', 'SKU'),
      col(lang, 'name', 'الصنف', 'Item'),
      col(lang, 'qty', 'الكمية', 'Qty', 'number'),
      col(lang, 'last_receipt', 'آخر استلام', 'Last receipt', 'date'),
      col(lang, 'days', 'الأيام', 'Days', 'integer'),
      col(lang, 'bucket', 'الفئة العمرية', 'Age bucket'),
      col(lang, 'value', 'القيمة', 'Value', 'money'),
    ],
    rows: out,
    totals: { value: sum(rows, 'value') },
    note:
      lang === 'ar'
        ? 'العمر = أيام منذ آخر استلام للصنف في المستودع (الرصيد كله يُحتسب في فئة آخر استلام، لا طبقات FIFO).'
        : 'Age = days since the last receipt of the item in the warehouse (the whole balance is aged from the last receipt, no FIFO layers).',
  };
};

const consumption: Builder = async (ctx) => {
  const binds: unknown[] = [ctx.params.date_from, ctx.params.date_to];
  let where = `m.created_at >= ?::date AND m.created_at < (?::date + 1) AND m.movement_type IN ('issue', 'waste')`;

  where += branchClause('m.branch_id', ctx, binds);

  if (ctx.params.warehouse_id) {
    where += ' AND m.warehouse_id = ?';
    binds.push(ctx.params.warehouse_id);
  }

  const rows = await query(
    ctx.db,
    `SELECT i.sku, i.name, u.code AS uom,
            -sum(m.qty_signed) FILTER (WHERE m.movement_type = 'issue') AS issued,
            -sum(m.qty_signed) FILTER (WHERE m.movement_type = 'waste') AS waste,
            -sum(m.qty_signed) AS total_qty,
            abs(sum(coalesce(m.total_cost, 0))) AS cost
       FROM ${APP}inv_stock_movements m
       JOIN ${APP}inv_items i ON i.id = m.item_id
       JOIN ${APP}uom_units u ON u.id = i.base_uom_id
      WHERE ${where}
      GROUP BY i.id, u.code
      ORDER BY cost DESC, i.name`,
    binds,
  );
  const lang = ctx.lang;

  return {
    columns: [
      col(lang, 'sku', 'الرمز', 'SKU'),
      col(lang, 'name', 'الصنف', 'Item'),
      col(lang, 'uom', 'الوحدة', 'Unit'),
      col(lang, 'issued', 'المصروف', 'Issued', 'number'),
      col(lang, 'waste', 'الهالك', 'Waste', 'number'),
      col(lang, 'total_qty', 'إجمالي الاستهلاك', 'Total consumed', 'number'),
      col(lang, 'cost', 'التكلفة', 'Cost', 'money'),
    ],
    rows,
    totals: { cost: sum(rows, 'cost') },
    note:
      lang === 'ar'
        ? 'الاستهلاك = حركات الصرف والهالك في الفترة بالوحدة الأساسية.'
        : 'Consumption = issue and waste movements in the period, base unit.',
  };
};

export const BUILDERS: Record<BuilderKey, Builder> = {
  'pos.sales_by_item': salesByItem,
  'pos.sales_by_category': salesByCategory,
  'pos.sales_by_hour': salesByHour,
  'pos.discounts': discounts,
  'pos.payment_methods': paymentMethods,
  'pos.shift_handover': shiftHandover,
  'hr.headcount': headcount,
  'hr.turnover': turnover,
  'hr.leave_balance': leaveBalance,
  'hr.department_payroll': departmentPayroll,
  'rcp.margin': recipeMargin,
  'inv.valuation': valuation,
  'inv.aging': aging,
  'inv.consumption': consumption,
};
