import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface RoleRow {
  id: string;
  code: string;
}

interface PermissionRow {
  id: string;
  code: string;
}

/*
 * R2_REPORT_COVERAGE (2026-11-09): document numbering permissions and the
 * receivables report definitions (data-driven catalog rows over the
 * rpt_v_* views created by migration 20261109180000). Reserved seed 092.
 * Idempotent; a role that does not exist is skipped.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'doc.numbering.view',
    'View Document Numbering',
    'View the numbering settings of every document type.',
    'SYS',
  ],
  [
    'doc.numbering.manage',
    'Manage Document Numbering',
    'Change the prefix, digits and next number of a document type.',
    'SYS',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['doc.numbering.view', 'doc.numbering.manage'],
  GENERAL_MANAGER: ['doc.numbering.view', 'doc.numbering.manage'],
  CFO: ['doc.numbering.view', 'doc.numbering.manage'],
  ACCOUNTANT: ['doc.numbering.view'],
  HQ_ACCOUNTANT: ['doc.numbering.view'],
  AUDITOR: ['doc.numbering.view'],
};

type ColType =
  'text' | 'integer' | 'number' | 'money' | 'percent' | 'date' | 'datetime';

interface Col {
  key: string;
  label: string;
  label_ar: string;
  type?: ColType;
}

const c = (
  key: string,
  label: string,
  label_ar: string,
  type?: ColType,
): Col => ({ key, label, label_ar, type });

interface Filter {
  name: string;
  column: string;
  type: 'string' | 'uuid' | 'date' | 'number' | 'boolean' | 'enum';
  op: 'eq' | 'gte' | 'lte' | 'like' | 'in';
  values?: string[];
  label: string;
  label_ar: string;
}

interface Definition {
  code: string;
  title: string;
  title_ar: string;
  description: string;
  description_ar: string;
  permission: string;
  view: string;
  columns: Col[];
  filters: Filter[];
  totals: string[];
  date_column: string | null;
  branch_column: string | null;
  order_by: string | null;
  orientation: 'portrait' | 'landscape';
  sort_order: number;
}

const CUSTOMER_FILTER: Filter = {
  name: 'customer_id',
  column: 'customer_id',
  type: 'uuid',
  op: 'eq',
  label: 'Customer',
  label_ar: 'الزبون',
};

const CURRENCY_FILTER: Filter = {
  name: 'currency_code',
  column: 'currency_code',
  type: 'string',
  op: 'eq',
  label: 'Currency',
  label_ar: 'العملة',
};

const DEFINITIONS: Definition[] = [
  {
    code: 'sal.rv_customer_balances',
    title: 'Customer balances',
    title_ar: 'أرصدة الزبائن',
    description:
      'What every customer owes: open invoices less unapplied receipts and credit notes.',
    description_ar:
      'ما على كل زبون: الفواتير المفتوحة ناقص السندات والإشعارات غير المطبقة.',
    permission: 'sal.statement.view',
    view: 'rpt_v_customer_balances',
    columns: [
      c('customer_no', 'Customer no.', 'رقم الزبون'),
      c('customer_name', 'Customer', 'الزبون'),
      c('currency_code', 'Currency', 'العملة'),
      c('invoiced', 'Invoiced', 'المفوتر', 'money'),
      c('paid', 'Paid', 'المسدد', 'money'),
      c('credited', 'Credited', 'إشعارات دائنة', 'money'),
      c('written_off', 'Written off', 'مشطوب', 'money'),
      c('open_invoices', 'Open invoices', 'فواتير مفتوحة', 'money'),
      c('unapplied_credit', 'Unapplied credit', 'رصيد غير مطبق', 'money'),
      c('net_balance', 'Net balance', 'الرصيد الصافي', 'money'),
      c('last_invoice_date', 'Last invoice', 'آخر فاتورة', 'date'),
      c('last_receipt_date', 'Last receipt', 'آخر قبض', 'date'),
    ],
    filters: [CUSTOMER_FILTER, CURRENCY_FILTER],
    totals: ['open_invoices', 'unapplied_credit', 'net_balance'],
    date_column: null,
    branch_column: 'branch_id',
    order_by: 'customer_no',
    orientation: 'landscape',
    sort_order: 400,
  },
  {
    code: 'sal.rv_receivables_aging',
    title: 'Debt aging',
    title_ar: 'أعمار الديون',
    description:
      'Open invoices by age since the due date, as of today. Use /sales/reports/aging for another date.',
    description_ar:
      'الفواتير المفتوحة حسب عمرها منذ الاستحقاق حتى اليوم. للتاريخ الآخر استخدم /sales/reports/aging.',
    permission: 'sal.aging.view',
    view: 'rpt_v_receivables_aging',
    columns: [
      c('customer_no', 'Customer no.', 'رقم الزبون'),
      c('customer_name', 'Customer', 'الزبون'),
      c('currency_code', 'Currency', 'العملة'),
      c('not_due', 'Not due', 'غير مستحق', 'money'),
      c('d1_30', '1-30 days', '1-30 يوم', 'money'),
      c('d31_60', '31-60 days', '31-60 يوم', 'money'),
      c('d61_90', '61-90 days', '61-90 يوم', 'money'),
      c('d90_plus', 'Over 90 days', 'أكثر من 90', 'money'),
      c('total', 'Total', 'الإجمالي', 'money'),
    ],
    filters: [CUSTOMER_FILTER, CURRENCY_FILTER],
    totals: ['not_due', 'd1_30', 'd31_60', 'd61_90', 'd90_plus', 'total'],
    date_column: null,
    branch_column: 'branch_id',
    order_by: 'customer_no',
    orientation: 'landscape',
    sort_order: 410,
  },
  {
    code: 'sal.rv_open_invoices',
    title: 'Open invoices',
    title_ar: 'الفواتير المفتوحة',
    description:
      'Posted invoices that are not fully paid, with the amount still due and the days overdue.',
    description_ar:
      'الفواتير المرحّلة غير المسددة بالكامل مع المتبقي وأيام التأخير.',
    permission: 'sal.invoice.view',
    view: 'rpt_v_open_invoices',
    columns: [
      c('invoice_no', 'Invoice no.', 'رقم الفاتورة'),
      c('invoice_date', 'Date', 'التاريخ', 'date'),
      c('due_date', 'Due date', 'الاستحقاق', 'date'),
      c('customer_no', 'Customer no.', 'رقم الزبون'),
      c('customer_name', 'Customer', 'الزبون'),
      c('currency_code', 'Currency', 'العملة'),
      c('total_amount', 'Total', 'الإجمالي', 'money'),
      c('paid_amount', 'Paid', 'المسدد', 'money'),
      c('credited_amount', 'Credited', 'إشعارات', 'money'),
      c('balance_due', 'Balance due', 'المتبقي', 'money'),
      c('days_overdue', 'Days overdue', 'أيام التأخير', 'integer'),
      c('collection_status', 'Collection', 'التحصيل'),
    ],
    filters: [
      CUSTOMER_FILTER,
      CURRENCY_FILTER,
      {
        name: 'min_days_overdue',
        column: 'days_overdue',
        type: 'number',
        op: 'gte',
        label: 'Min days overdue',
        label_ar: 'أيام التأخير (حد أدنى)',
      },
    ],
    totals: ['balance_due'],
    date_column: 'invoice_date',
    branch_column: 'branch_id',
    order_by: 'due_date',
    orientation: 'landscape',
    sort_order: 420,
  },
  {
    code: 'sal.rv_receipt_vouchers',
    title: 'Receipt vouchers',
    title_ar: 'سندات القبض',
    description:
      'Every customer receipt voucher with its method, cheque details and status.',
    description_ar: 'كل سندات القبض مع طريقة الدفع وبيانات الشيك والحالة.',
    permission: 'sal.receipt_voucher.view',
    view: 'rpt_v_receipt_vouchers',
    columns: [
      c('voucher_no', 'Voucher no.', 'رقم السند'),
      c('voucher_date', 'Date', 'التاريخ', 'date'),
      c('customer_no', 'Customer no.', 'رقم الزبون'),
      c('customer_name', 'Customer', 'الزبون'),
      c('voucher_type', 'Type', 'النوع'),
      c('payment_method', 'Method', 'طريقة الدفع'),
      c('amount', 'Amount', 'المبلغ', 'money'),
      c('currency_code', 'Currency', 'العملة'),
      c('status', 'Status', 'الحالة'),
      c('cheque_no', 'Cheque no.', 'رقم الشيك'),
      c('cheque_due_date', 'Cheque due', 'استحقاق الشيك', 'date'),
    ],
    filters: [
      CUSTOMER_FILTER,
      {
        name: 'status',
        column: 'status',
        type: 'enum',
        op: 'eq',
        values: ['draft', 'posted', 'reversed', 'cancelled'],
        label: 'Status',
        label_ar: 'الحالة',
      },
      {
        name: 'payment_method',
        column: 'payment_method',
        type: 'enum',
        op: 'eq',
        values: ['cash', 'card', 'wallet', 'bank_transfer', 'cheque'],
        label: 'Method',
        label_ar: 'طريقة الدفع',
      },
    ],
    totals: ['amount'],
    date_column: 'voucher_date',
    branch_column: 'branch_id',
    order_by: 'voucher_date',
    orientation: 'landscape',
    sort_order: 430,
  },
  {
    code: 'sal.rv_customer_cards',
    title: 'Customer cards',
    title_ar: 'دليل الزبائن',
    description:
      'A card per customer: terms, credit limit, contact and open balance.',
    description_ar:
      'بطاقة لكل زبون: الشروط وسقف الائتمان والاتصال والرصيد المفتوح.',
    permission: 'sal.customer.view',
    view: 'rpt_v_customer_cards',
    columns: [
      c('customer_no', 'Customer no.', 'رقم الزبون'),
      c('customer_name', 'Name', 'الاسم'),
      c('customer_type', 'Type', 'النوع'),
      c('tax_registration_no', 'Tax no.', 'الرقم الضريبي'),
      c('payment_terms_days', 'Terms (days)', 'الأجل (يوم)', 'integer'),
      c('credit_limit', 'Credit limit', 'سقف الائتمان', 'money'),
      c('open_balance', 'Open balance', 'الرصيد المفتوح', 'money'),
      c('status', 'Status', 'الحالة'),
      c('contact_name', 'Contact', 'جهة الاتصال'),
      c('contact_phone', 'Phone', 'الهاتف'),
    ],
    filters: [
      {
        name: 'status',
        column: 'status',
        type: 'enum',
        op: 'eq',
        values: ['active', 'inactive', 'on_hold', 'blacklisted'],
        label: 'Status',
        label_ar: 'الحالة',
      },
      {
        name: 'name',
        column: 'customer_name',
        type: 'string',
        op: 'like',
        label: 'Name contains',
        label_ar: 'الاسم يحتوي',
      },
    ],
    totals: ['open_balance'],
    date_column: null,
    branch_column: null,
    order_by: 'customer_no',
    orientation: 'landscape',
    sort_order: 440,
  },
  {
    code: 'sal.rv_cheque_portfolio',
    title: 'Cheque portfolio',
    title_ar: 'محفظة الشيكات',
    description:
      'Received cheques (sales receipts and POS) by status, with due dates and totals.',
    description_ar:
      'الشيكات الواردة (سندات القبض والكاشير) حسب الحالة وتواريخ الاستحقاق والمجاميع.',
    permission: 'sal.receipt_voucher.view',
    view: 'rpt_v_cheque_portfolio',
    columns: [
      c('source', 'Source', 'المصدر'),
      c('document_no', 'Document', 'المستند'),
      c('cheque_no', 'Cheque no.', 'رقم الشيك'),
      c('bank_name', 'Bank', 'البنك'),
      c('drawer_name', 'Drawer', 'الساحب'),
      c('customer_name', 'Customer', 'الزبون'),
      c('received_date', 'Received', 'تاريخ الاستلام', 'date'),
      c('due_date', 'Due', 'الاستحقاق', 'date'),
      c('amount', 'Amount', 'المبلغ', 'money'),
      c('currency_code', 'Currency', 'العملة'),
      c('status', 'Status', 'الحالة'),
    ],
    filters: [
      {
        name: 'status',
        column: 'status',
        type: 'enum',
        op: 'eq',
        values: [
          'received',
          'pending_deposit',
          'deposited',
          'cleared',
          'bounced',
          'replaced',
          'written_off',
        ],
        label: 'Status',
        label_ar: 'الحالة',
      },
      {
        name: 'source',
        column: 'source',
        type: 'enum',
        op: 'eq',
        values: ['sales_receipt', 'pos'],
        label: 'Source',
        label_ar: 'المصدر',
      },
      CURRENCY_FILTER,
    ],
    totals: ['amount'],
    date_column: 'due_date',
    branch_column: 'branch_id',
    order_by: 'due_date',
    orientation: 'landscape',
    sort_order: 450,
  },
  {
    code: 'sal.rv_dormant_customers',
    title: 'Dormant customers',
    title_ar: 'الزبائن الراكدون',
    description:
      'Customers who have not bought for a while, as a call list for the account manager.',
    description_ar:
      'الزبائن الذين لم يشتروا منذ فترة، كقائمة اتصال لمسؤول الحساب.',
    permission: 'sal.report.view',
    view: 'rpt_v_dormant_customers',
    columns: [
      c('customer_no', 'Customer no.', 'رقم الزبون'),
      c('customer_name', 'Customer', 'الزبون'),
      c('contact_phone', 'Phone', 'الهاتف'),
      c('contact_email', 'Email', 'البريد'),
      c('last_invoice_date', 'Last invoice', 'آخر فاتورة', 'date'),
      c(
        'days_since_last_invoice',
        'Days since',
        'أيام منذ آخر شراء',
        'integer',
      ),
      c('invoice_count', 'Invoices', 'عدد الفواتير', 'integer'),
      c('total_invoiced', 'Total invoiced', 'إجمالي المفوتر', 'money'),
    ],
    filters: [
      {
        name: 'min_days',
        column: 'days_since_last_invoice',
        type: 'number',
        op: 'gte',
        label: 'Not bought for (days)',
        label_ar: 'لم يشترِ منذ (يوم)',
      },
    ],
    totals: ['total_invoiced'],
    date_column: null,
    branch_column: null,
    order_by: 'dormancy_sort',
    orientation: 'landscape',
    sort_order: 460,
  },
];

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description, ownerModule] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        continue;
      }

      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (rows.length !== permissionCodes.length) {
        throw new Error(
          `R2_REPORT_COVERAGE permissions for ${roleCode} were not all found`,
        );
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          rows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }

    for (const d of DEFINITIONS) {
      const row = {
        code: d.code,
        group_key: 'sales',
        module: 'sales',
        title: d.title,
        title_ar: d.title_ar,
        description: d.description,
        description_ar: d.description_ar,
        permission: d.permission,
        scope: 'any',
        source_type: 'view',
        source_key: d.view,
        columns: JSON.stringify(d.columns),
        filters: JSON.stringify(d.filters),
        totals: d.totals,
        date_column: d.date_column,
        branch_column: d.branch_column,
        order_by: d.order_by,
        orientation: d.orientation,
        sort_order: d.sort_order,
        is_active: true,
        source_note:
          'R2_REPORT_COVERAGE (view created by migration 20261109180000)',
      };

      await trx('rpt_custom_reports')
        .withSchema(APP_SCHEMA)
        .insert(row)
        .onConflict('code')
        .merge({
          title: row.title,
          title_ar: row.title_ar,
          description: row.description,
          description_ar: row.description_ar,
          permission: row.permission,
          source_key: row.source_key,
          columns: row.columns,
          filters: row.filters,
          totals: row.totals,
          date_column: row.date_column,
          branch_column: row.branch_column,
          order_by: row.order_by,
          orientation: row.orientation,
          sort_order: row.sort_order,
          is_active: true,
          updated_at: new Date(),
        });
    }
  });
}
