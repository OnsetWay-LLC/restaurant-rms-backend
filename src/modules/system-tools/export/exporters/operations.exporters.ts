import { isBranchInScope } from '../../../../auth/authorization/data-scope';
import { CustomersService } from '../../../crm/customers/customers.service';
import { ListCustomersQueryDto } from '../../../crm/dto/customer.dto';
import { ListEmployeesQueryDto } from '../../../hr/employees/dto/list-employees-query.dto';
import { EmployeesService } from '../../../hr/employees/employees.service';
import { ListPayrollQueryDto } from '../../../hr/payroll/dto/list-payroll-query.dto';
import { PayrollService } from '../../../hr/payroll/payroll.service';
import { ListInvoicesQueryDto as PosListInvoicesQueryDto } from '../../../pos/orders/dto/payment.dto';
import { ListRefundsQueryDto } from '../../../pos/orders/dto/refund.dto';
import { InvoicesService as PosInvoicesService } from '../../../pos/orders/invoices.service';
import { RefundsService } from '../../../pos/orders/refunds.service';
import { ListInvoicesQueryDto as SalListInvoicesQueryDto } from '../../../sales/invoices/invoices.dto';
import { SalInvoicesService } from '../../../sales/invoices/invoices.service';
import { isRecord } from '../../common/rows';
import type { Row } from '../../common/rows';
import type { ExporterDef } from '../export.types';

import {
  BRANCH_FILTER,
  FROM_FILTER,
  TO_FILTER,
  col,
  collectByDay,
  fd,
} from './helpers';

const DAY_FILTERS = [
  BRANCH_FILTER,
  fd('business_date', 'date', 'One business day (YYYY-MM-DD).'),
  fd('from', 'date', 'First business day (default: 6 days ago, max 93 days).'),
  fd('to', 'date', 'Last business day (default: today).'),
];

export const OPERATIONS_EXPORTERS: ExporterDef[] = [
  {
    key: 'customers',
    title: 'Customers (CRM)',
    title_ar: 'العملاء (CRM)',
    module: 'crm',
    permission: 'crm.customer.view',
    filters: [
      fd('q', 'string', 'Name or phone.'),
      fd('segment', 'enum', 'new | active | regular | at_risk | churned.'),
      fd('blacklisted', 'boolean', 'Only blacklisted / not blacklisted.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(CustomersService);
      const { rows, truncated } = await ctx.pages(
        ListCustomersQueryDto,
        filters,
        100,
        (query) => service.list(query),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Customers',
            name_ar: 'العملاء',
            rows,
            columns: [
              col('name', 'Name', 'الاسم', 'text', { width: 30 }),
              col('phone', 'Phone', 'الهاتف'),
              col('segment_code', 'Segment', 'الشريحة'),
              col('lifetime_orders', 'Orders', 'عدد الطلبات', 'integer'),
              col(
                'lifetime_spend',
                'Lifetime spend',
                'إجمالي الإنفاق',
                'money',
              ),
              col('last_order_at', 'Last order', 'آخر طلب', 'datetime'),
              col('is_blacklisted', 'Blacklisted', 'قائمة سوداء', 'boolean'),
              col(
                'anonymized_at',
                'Anonymized at',
                'تاريخ إخفاء الهوية',
                'datetime',
              ),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'pos-invoices',
    title: 'POS invoices',
    title_ar: 'فواتير نقطة البيع',
    module: 'pos',
    permission: 'pos.invoice.view',
    filters: DAY_FILTERS,
    load: async (filters, ctx) => {
      const service = ctx.get(PosInvoicesService);
      const { rows, truncated } = await collectByDay(
        ctx,
        PosListInvoicesQueryDto,
        filters,
        (query) => service.list(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'POS invoices',
            name_ar: 'فواتير نقطة البيع',
            rows,
            columns: [
              col('invoice_no', 'Invoice no.', 'رقم الفاتورة'),
              col('business_date', 'Business date', 'يوم العمل', 'date'),
              col('issued_at', 'Issued at', 'وقت الإصدار', 'datetime'),
              col('currency_code', 'Currency', 'العملة'),
              col('grand_total', 'Grand total', 'الإجمالي', 'money'),
              col('tip_total', 'Tips', 'البقشيش', 'money'),
              col('status', 'Status', 'الحالة'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'pos-refunds',
    title: 'POS refunds',
    title_ar: 'مرتجعات نقطة البيع',
    module: 'pos',
    permission: 'pos.invoice.view',
    filters: DAY_FILTERS,
    load: async (filters, ctx) => {
      const service = ctx.get(RefundsService);
      const { rows, truncated } = await collectByDay(
        ctx,
        ListRefundsQueryDto,
        filters,
        (query) => service.list(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'POS refunds',
            name_ar: 'مرتجعات نقطة البيع',
            rows,
            columns: [
              col('refund_no', 'Refund no.', 'رقم المرتجع'),
              col('business_date', 'Business date', 'يوم العمل', 'date'),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('method', 'Method', 'الطريقة'),
              col('amount', 'Amount', 'المبلغ', 'money'),
              col('net_amount', 'Net', 'الصافي', 'money'),
              col('tax_amount', 'Tax', 'الضريبة', 'money'),
              col(
                'service_charge_amount',
                'Service charge',
                'رسوم الخدمة',
                'money',
              ),
              col('currency_code', 'Currency', 'العملة'),
              col('reason_code', 'Reason code', 'سبب المرتجع'),
              col('reason', 'Reason', 'التفاصيل', 'text', { width: 30 }),
              col('reference', 'Reference', 'المرجع'),
              col('status', 'Status', 'الحالة'),
              col('created_at', 'Created at', 'وقت الإنشاء', 'datetime'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'sales-invoices',
    title: 'Sales (B2B) invoices',
    title_ar: 'فواتير المبيعات (SAL)',
    module: 'sales',
    permission: 'sal.invoice.view',
    filters: [
      fd('customer_id', 'uuid', 'One SAL customer.'),
      BRANCH_FILTER,
      fd('status', 'enum', 'Invoice status.'),
      fd('collection_status', 'enum', 'Collection status.'),
      FROM_FILTER,
      TO_FILTER,
      fd('q', 'string', 'Invoice number.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(SalInvoicesService);
      const { rows, truncated } = await ctx.pages(
        SalListInvoicesQueryDto,
        filters,
        200,
        (query) => service.list(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Sales invoices',
            name_ar: 'فواتير المبيعات',
            rows,
            columns: [
              col('invoice_no', 'Invoice no.', 'رقم الفاتورة'),
              col('customer_name', 'Customer', 'العميل', 'text', { width: 30 }),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('invoice_date', 'Invoice date', 'تاريخ الفاتورة', 'date'),
              col('due_date', 'Due date', 'تاريخ الاستحقاق', 'date'),
              col('status', 'Status', 'الحالة'),
              col('collection_status', 'Collection', 'التحصيل'),
              col('currency_code', 'Currency', 'العملة'),
              col(
                'subtotal_amount',
                'Subtotal',
                'المجموع قبل الضريبة',
                'money',
              ),
              col(
                'service_charge_amount',
                'Service charge',
                'رسوم الخدمة',
                'money',
              ),
              col('tax_amount', 'Tax', 'الضريبة', 'money'),
              col('total_amount', 'Total', 'الإجمالي', 'money'),
              col('paid_amount', 'Paid', 'المدفوع', 'money'),
              col('credited_amount', 'Credited', 'إشعارات دائنة', 'money'),
              col('written_off_amount', 'Written off', 'المعدوم', 'money'),
              col('balance', 'Balance', 'الرصيد', 'money'),
              col('po_reference', 'PO reference', 'مرجع أمر الشراء'),
              col('billing_period', 'Billing period', 'فترة الفوترة'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'employees',
    title: 'Employees',
    title_ar: 'الموظفون',
    module: 'hr',
    permission: 'hr.employee.view',
    filters: [
      BRANCH_FILTER,
      fd('employment_status', 'enum', 'Employment status.'),
      fd('position_id', 'uuid', 'One position.'),
      fd('search', 'string', 'Name, code or national id.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(EmployeesService);
      const { rows, truncated } = await ctx.pages(
        ListEmployeesQueryDto,
        filters,
        100,
        (query) => service.getEmployees(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Employees',
            name_ar: 'الموظفون',
            rows,
            columns: [
              col('employee_code', 'Code', 'الرقم الوظيفي'),
              col('full_name', 'Name', 'الاسم', 'text', { width: 30 }),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('position_title', 'Position', 'المسمى الوظيفي'),
              col('employment_status', 'Status', 'الحالة'),
              col('hire_date', 'Hire date', 'تاريخ التعيين', 'date'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'payroll-runs',
    title: 'Payroll runs',
    title_ar: 'مسيرات الرواتب',
    module: 'hr',
    permission: 'hr.payroll.view',
    filters: [
      fd('year', 'number', 'Payroll year, e.g. 2026.'),
      fd('status', 'enum', 'draft | pending_approval | posted | cancelled.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(PayrollService);
      const query = await ctx.query(ListPayrollQueryDto, filters);
      const result: unknown = await service.listRuns(query.year, query.status);
      const rows: Row[] = Array.isArray(result)
        ? result
            .filter(isRecord)
            .filter((run) =>
              isBranchInScope(
                ctx.scope,
                typeof run.branch_id === 'string' ? run.branch_id : null,
              ),
            )
        : [];

      return {
        sheets: [
          {
            name: 'Payroll runs',
            name_ar: 'مسيرات الرواتب',
            rows,
            columns: [
              col('period_month', 'Period', 'الشهر'),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('status', 'Status', 'الحالة'),
              col('employee_count', 'Employees', 'عدد الموظفين', 'integer'),
              col('total_earnings', 'Earnings', 'الاستحقاقات', 'money'),
              col('total_deductions', 'Deductions', 'الاستقطاعات', 'money'),
              col('total_gross', 'Gross', 'الإجمالي', 'money'),
              col('total_employee_ss', 'Employee SS', 'ضمان الموظف', 'money'),
              col(
                'total_employer_ss',
                'Employer SS',
                'ضمان صاحب العمل',
                'money',
              ),
              col('total_advance_deductions', 'Advances', 'خصم السلف', 'money'),
              col('total_net', 'Net pay', 'صافي الرواتب', 'money'),
              col('currency_code', 'Currency', 'العملة'),
              col(
                'calculated_at',
                'Calculated at',
                'تاريخ الاحتساب',
                'datetime',
              ),
              col('approved_at', 'Approved at', 'تاريخ الاعتماد', 'datetime'),
            ],
          },
        ],
      };
    },
  },
];
