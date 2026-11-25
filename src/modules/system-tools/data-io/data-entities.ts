import type { XlsxColumnType } from '../common/xlsx-writer';

import { N3_ENTITIES, N3_OVERRIDES } from './data-entities.n3';
import { T1_ENTITIES } from './data-entities.t1';

/*
 * Table-driven data entities (FR-DIO-001..008). One definition gives the
 * template, the export (with readable codes instead of ids), the dry-run
 * and the import (all-or-nothing transaction, insert / skip / upsert) of a
 * master table. Entities whose create rules live in a module service
 * (inventory items, suppliers, customers) keep their existing importers in
 * ../import/importers.ts; the registry merges both (data-io.registry.ts).
 */

export type EntityColumnType =
  | 'text'
  | 'integer'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'enum'
  | 'ref'
  /* N3: several enum words in one cell, separated by , ; or | (stored as text[]) */
  | 'list';

export interface EntityRef {
  /* table of the referenced row (schema app) */
  table: string;
  /* column of that table holding the code / name written in the file */
  key: string;
  /*
   * The same key may exist once per branch: the lookup also requires
   * refRow[refColumn] === the id resolved from the row's `rowColumn`.
   */
  scope?: { rowColumn: string; refColumn: string };
}

export interface EntityColumn {
  /* header in templates / exports (snake_case, matched case-insensitively) */
  name: string;
  /* database column written (ids for refs) */
  db: string;
  type: EntityColumnType;
  required?: boolean;
  max?: number;
  min?: number;
  maxValue?: number;
  scale?: number;
  values?: readonly string[];
  ref?: EntityRef;
  ar: string;
  desc: string;
  example: string;
  /* exported but not part of the import template */
  readonly?: boolean;
  xlsx?: XlsxColumnType;
}

export interface DeriveResult {
  error?: string;
  /* extra database columns to write (e.g. level of a category) */
  set?: Record<string, unknown>;
}

export type RefRowLookup = (
  table: string,
  id: string,
) => Record<string, unknown> | undefined;

export type DeriveFn = (
  values: Record<string, unknown>,
  refRow: RefRowLookup,
) => DeriveResult;

export interface DataEntityDef {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  kind: 'master' | 'transaction';
  table: string;
  permission_view: string;
  permission_import?: string;
  import: boolean;
  upsert: boolean;
  sensitive?: boolean;
  /* column names (not db names) that identify a row */
  natural_key: string[];
  columns: EntityColumn[];
  insert_defaults?: Record<string, unknown>;
  protect?: { column: string; value: unknown; message: string };
  derive?: DeriveFn;
  depends_on?: string[];
  branch_column?: string;
  date_column?: string;
  order_by: string;
  /* N3: import runs through a module service importer (import/importers.n3.ts) */
  service_import?: boolean;
  /* N3: why this entity has no import (transactions with posting / stock effects) */
  import_blocked_reason?: { en: string; ar: string };
  /* N3: tables that may be missing on an older database; the entity is then reported unavailable */
  requires_tables?: string[];
}

const STATUS_ACTIVE = ['active', 'inactive'] as const;

function text(
  name: string,
  ar: string,
  example: string,
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  return {
    name,
    db: name,
    type: 'text',
    ar,
    desc: ar,
    example,
    max: 150,
    ...extra,
  };
}

function int(
  name: string,
  ar: string,
  example: string,
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  return {
    name,
    db: name,
    type: 'integer',
    ar,
    desc: ar,
    example,
    xlsx: 'integer',
    ...extra,
  };
}

function dec(
  name: string,
  ar: string,
  example: string,
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  return {
    name,
    db: name,
    type: 'decimal',
    ar,
    desc: ar,
    example,
    scale: 4,
    xlsx: 'money',
    ...extra,
  };
}

function bool(
  name: string,
  ar: string,
  example: string,
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  return { name, db: name, type: 'boolean', ar, desc: ar, example, ...extra };
}

function oneOf(
  name: string,
  values: readonly string[],
  ar: string,
  example: string,
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  return {
    name,
    db: name,
    type: 'enum',
    values,
    ar,
    desc: `${ar} (${values.join(' | ')})`,
    example,
    ...extra,
  };
}

function ref(
  name: string,
  db: string,
  table: string,
  key: string,
  ar: string,
  example: string,
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  return {
    name,
    db,
    type: 'ref',
    ref: { table, key },
    ar,
    desc: ar,
    example,
    max: 150,
    ...extra,
  };
}

function ro(
  name: string,
  ar: string,
  xlsx?: XlsxColumnType,
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  return {
    name,
    db: name,
    type: 'text',
    ar,
    desc: ar,
    example: '',
    readonly: true,
    xlsx,
    ...extra,
  };
}

const BRANCH_REF = (
  required = false,
  name = 'branch_code',
  db = 'branch_id',
): EntityColumn =>
  ref(name, db, 'branches', 'code', 'رمز الفرع', 'BR-01', {
    required,
    max: 30,
  });

const num = (value: unknown): number =>
  typeof value === 'number' ? value : Number(value);

export const DATA_ENTITIES: DataEntityDef[] = [
  /* ------------------------------ menu ------------------------------ */
  {
    key: 'menu-categories',
    title: 'Menu categories',
    title_ar: 'فئات المنيو',
    module: 'menu',
    kind: 'master',
    table: 'mnu_categories',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.category.create',
    import: true,
    upsert: true,
    natural_key: ['name', 'branch_code'],
    branch_column: 'branch_id',
    order_by: 'name',
    insert_defaults: {},
    columns: [
      text('name', 'اسم الفئة', 'Burgers', { required: true, max: 120 }),
      BRANCH_REF(),
      ref(
        'parent_name',
        'parent_category_id',
        'mnu_categories',
        'name',
        'اسم الفئة الأم (موجودة مسبقاً)',
        'Food',
        { max: 120 },
      ),
      int('sort_order', 'الترتيب', '10', { min: 0, maxValue: 100000 }),
      oneOf('status', STATUS_ACTIVE, 'الحالة', 'active'),
    ],
    derive: (values, refRow) => {
      const parentId = values.parent_category_id;

      if (typeof parentId !== 'string') {
        return { set: { level: 1 } };
      }

      const parent = refRow('mnu_categories', parentId);
      const level = parent ? num(parent.level) + 1 : 1;

      return level > 3
        ? { error: 'Categories can be at most 3 levels deep.' }
        : { set: { level } };
    },
  },
  {
    key: 'menu-items',
    title: 'Menu items',
    title_ar: 'أصناف المنيو',
    module: 'menu',
    kind: 'master',
    table: 'mnu_items',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.item.create',
    import: true,
    upsert: true,
    natural_key: ['sku'],
    branch_column: 'branch_id',
    order_by: 'name',
    depends_on: ['menu-categories'],
    insert_defaults: { status: 'draft' },
    columns: [
      text('sku', 'رمز الصنف (SKU)', 'BRG-001', { required: true, max: 60 }),
      text('name', 'اسم الصنف', 'Classic burger', { required: true }),
      ref(
        'category_name',
        'category_id',
        'mnu_categories',
        'name',
        'اسم الفئة (موجودة مسبقاً)',
        'Burgers',
        { required: true, max: 120 },
      ),
      BRANCH_REF(),
      dec('base_price', 'السعر الأساسي (أكبر من صفر)', '3.500', {
        required: true,
        min: 0.001,
        maxValue: 1000000,
      }),
      text('description', 'الوصف', 'Beef patty', { max: 500 }),
      text('default_tax_group_code', 'رمز مجموعة الضريبة', 'GS16', { max: 40 }),
      int('sort_order', 'الترتيب', '10', { min: 0, maxValue: 100000 }),
      oneOf('status', ['draft', 'active', 'inactive'], 'الحالة', 'draft'),
    ],
  },
  {
    key: 'modifier-groups',
    title: 'Modifier groups',
    title_ar: 'مجموعات الإضافات',
    module: 'menu',
    kind: 'master',
    table: 'mnu_modifier_groups',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.modifier.create',
    import: true,
    upsert: true,
    natural_key: ['name'],
    order_by: 'name',
    columns: [
      text('name', 'اسم المجموعة', 'Sauces', { required: true, max: 120 }),
      int('min_select', 'الحد الأدنى للاختيار', '0', { min: 0, maxValue: 50 }),
      int('max_select', 'الحد الأقصى للاختيار', '2', { min: 1, maxValue: 50 }),
      bool('is_required', 'إلزامية', 'false'),
      oneOf('status', STATUS_ACTIVE, 'الحالة', 'active'),
    ],
    derive: (values) => {
      const min = values.min_select === undefined ? 0 : num(values.min_select);
      const max = values.max_select === undefined ? 1 : num(values.max_select);

      if (min > max) {
        return { error: 'min_select cannot be greater than max_select.' };
      }

      if (values.is_required === true && min < 1) {
        return { error: 'A required group needs min_select of at least 1.' };
      }

      return {};
    },
  },
  {
    key: 'modifier-options',
    title: 'Modifier options',
    title_ar: 'خيارات الإضافات',
    module: 'menu',
    kind: 'master',
    table: 'mnu_modifier_options',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.modifier.create',
    import: true,
    upsert: true,
    natural_key: ['group_name', 'name'],
    order_by: 'name',
    depends_on: ['modifier-groups'],
    columns: [
      ref(
        'group_name',
        'modifier_group_id',
        'mnu_modifier_groups',
        'name',
        'اسم المجموعة (موجودة مسبقاً)',
        'Sauces',
        { required: true, max: 120 },
      ),
      text('name', 'اسم الخيار', 'Garlic', { required: true, max: 120 }),
      dec('price_delta', 'فرق السعر', '0.250', {
        min: -100000,
        maxValue: 100000,
      }),
      int('sort_order', 'الترتيب', '10', { min: 0, maxValue: 100000 }),
      bool('is_default', 'افتراضي', 'false'),
      oneOf('status', STATUS_ACTIVE, 'الحالة', 'active'),
    ],
  },
  /* ------------------------------ tables ----------------------------- */
  {
    key: 'table-sections',
    title: 'Table sections',
    title_ar: 'أقسام الطاولات',
    module: 'pos',
    kind: 'master',
    table: 'tbl_sections',
    permission_view: 'pos.table.view',
    permission_import: 'pos.table.manage',
    import: true,
    upsert: true,
    natural_key: ['branch_code', 'name'],
    branch_column: 'branch_id',
    order_by: 'name',
    columns: [
      BRANCH_REF(true),
      text('name', 'اسم القسم', 'Terrace', { required: true, max: 100 }),
      int('sort_order', 'الترتيب', '1', { min: 0, maxValue: 100000 }),
      bool('is_active', 'فعّال', 'true'),
    ],
  },
  {
    key: 'tables',
    title: 'Tables',
    title_ar: 'الطاولات',
    module: 'pos',
    kind: 'master',
    table: 'tbl_tables',
    permission_view: 'pos.table.view',
    permission_import: 'pos.table.manage',
    import: true,
    upsert: true,
    natural_key: ['branch_code', 'code'],
    branch_column: 'branch_id',
    order_by: 'code',
    depends_on: ['table-sections'],
    columns: [
      BRANCH_REF(true),
      {
        ...ref(
          'section_name',
          'section_id',
          'tbl_sections',
          'name',
          'اسم القسم (ضمن نفس الفرع)',
          'Terrace',
          { required: true, max: 100 },
        ),
        ref: {
          table: 'tbl_sections',
          key: 'name',
          scope: { rowColumn: 'branch_code', refColumn: 'branch_id' },
        },
      },
      text('code', 'رقم / رمز الطاولة', 'T-12', { required: true, max: 20 }),
      int('seats', 'عدد المقاعد', '4', { min: 1, maxValue: 100 }),
      bool('is_active', 'فعّالة', 'true'),
    ],
  },
  /* ------------------------------ HR / org --------------------------- */
  {
    key: 'departments',
    title: 'Departments',
    title_ar: 'الأقسام',
    module: 'organization',
    kind: 'master',
    table: 'org_departments',
    permission_view: 'org.department.view',
    permission_import: 'org.department.manage',
    import: true,
    upsert: true,
    natural_key: ['name', 'branch_code'],
    branch_column: 'branch_id',
    order_by: 'name',
    columns: [
      text('name', 'اسم القسم', 'Kitchen', { required: true }),
      BRANCH_REF(),
      ref(
        'parent_name',
        'parent_department_id',
        'org_departments',
        'name',
        'اسم القسم الأعلى (موجود مسبقاً)',
        'Operations',
      ),
    ],
  },
  {
    key: 'positions',
    title: 'Job positions',
    title_ar: 'المسميات الوظيفية',
    module: 'hr',
    kind: 'master',
    table: 'hr_positions',
    permission_view: 'hr.position.view',
    permission_import: 'hr.position.create',
    import: true,
    upsert: true,
    natural_key: ['title'],
    order_by: 'title',
    depends_on: ['departments'],
    columns: [
      text('title', 'المسمى الوظيفي', 'Head chef', { required: true }),
      ref(
        'department_name',
        'department_id',
        'org_departments',
        'name',
        'اسم القسم (موجود مسبقاً)',
        'Kitchen',
      ),
      int('grade_level', 'الدرجة', '3', { min: 0, maxValue: 100 }),
      { ...bool('active', 'فعّال', 'true') },
    ],
  },
  {
    key: 'leave-types',
    title: 'Leave types',
    title_ar: 'أنواع الإجازات',
    module: 'attendance',
    kind: 'master',
    table: 'att_leave_types',
    permission_view: 'hr.employee.view',
    permission_import: 'att.leave_type.configure',
    import: true,
    upsert: true,
    natural_key: ['code'],
    order_by: 'sort_order',
    protect: {
      column: 'is_system',
      value: true,
      message: 'System leave types cannot be changed by import.',
    },
    columns: [
      text('code', 'رمز الإجازة', 'ANNUAL2', { required: true, max: 30 }),
      text('name', 'الاسم', 'Annual leave', { required: true, max: 100 }),
      bool('is_paid', 'مدفوعة', 'true'),
      dec('annual_days', 'الأيام السنوية', '14', {
        scale: 2,
        min: 0,
        maxValue: 366,
        xlsx: 'number',
      }),
      int('max_consecutive_days', 'أقصى أيام متتالية', '10', {
        min: 1,
        maxValue: 366,
      }),
      bool('allow_excess_as_deduction', 'الزيادة تُخصم من الراتب', 'true'),
      bool('is_active', 'فعّال', 'true'),
      int('sort_order', 'الترتيب', '100', { min: 0, maxValue: 100000 }),
    ],
  },
  /* ------------------------------ finance ---------------------------- */
  {
    key: 'exchange-rates',
    title: 'Exchange rates',
    title_ar: 'أسعار الصرف',
    module: 'organization',
    kind: 'master',
    table: 'org_exchange_rates',
    permission_view: 'org.fx_rate.view',
    permission_import: 'org.fx_rate.manage',
    import: true,
    upsert: false,
    natural_key: ['from_currency_code', 'to_currency_code', 'rate_date'],
    order_by: 'rate_date',
    date_column: 'rate_date',
    insert_defaults: { source: 'manual' },
    columns: [
      text('from_currency_code', 'من عملة', 'USD', {
        required: true,
        max: 3,
        min: 3,
      }),
      text('to_currency_code', 'إلى عملة', 'JOD', {
        required: true,
        max: 3,
        min: 3,
      }),
      {
        name: 'rate_date',
        db: 'rate_date',
        type: 'date',
        required: true,
        ar: 'تاريخ السعر',
        desc: 'تاريخ السعر',
        example: '2026-11-02',
        xlsx: 'date',
      },
      dec('rate', 'السعر (1 وحدة من العملة الأولى)', '0.709', {
        required: true,
        scale: 8,
        min: 0.00000001,
        maxValue: 1000000,
        xlsx: 'number',
      }),
    ],
  },
  /* ------------------- export-only master / transaction ------------- */
  {
    key: 'chart-of-accounts',
    title: 'Chart of accounts',
    title_ar: 'دليل الحسابات',
    module: 'accounting',
    kind: 'master',
    table: 'acc_accounts',
    permission_view: 'acc.chart-of-accounts.view',
    import: false,
    upsert: false,
    natural_key: ['code', 'book_branch_code'],
    order_by: 'code',
    branch_column: 'book_branch_id',
    columns: [
      BRANCH_REF(false, 'book_branch_code', 'book_branch_id'),
      text('code', 'رمز الحساب', '1101', { max: 20 }),
      text('name', 'اسم الحساب', 'Cash', { max: 200 }),
      ro('account_type', 'النوع'),
      ro('level', 'المستوى', 'integer'),
      ro('statement', 'القائمة'),
      ro('is_postable', 'يقبل الترحيل'),
      ro('is_active', 'فعّال'),
    ],
  },
  {
    key: 'branches',
    title: 'Branches',
    title_ar: 'الفروع',
    module: 'organization',
    kind: 'master',
    table: 'branches',
    permission_view: 'org.branch.view',
    import: false,
    upsert: false,
    natural_key: ['code'],
    order_by: 'code',
    columns: [
      text('code', 'الرمز', 'BR-01', { max: 30 }),
      text('name', 'الاسم', 'Main branch'),
      ro('contract_type', 'نوع العقد'),
      ro('currency_code', 'العملة'),
      ro('timezone_code', 'المنطقة الزمنية'),
      ro('country_code', 'الدولة'),
      ro('status', 'الحالة'),
      ro('is_head_office', 'المقر الرئيسي'),
    ],
  },
  {
    key: 'warehouses',
    title: 'Warehouses',
    title_ar: 'المستودعات',
    module: 'inventory',
    kind: 'master',
    table: 'warehouses',
    permission_view: 'inv.warehouse.view',
    import: false,
    upsert: false,
    natural_key: ['code'],
    order_by: 'code',
    branch_column: 'branch_id',
    columns: [
      BRANCH_REF(),
      text('code', 'الرمز', 'WH-01', { max: 30 }),
      text('name', 'الاسم', 'Main store'),
      ro('warehouse_type', 'النوع'),
      ro('status', 'الحالة'),
      ro('is_active', 'فعّال'),
    ],
  },
  {
    key: 'uom-units',
    title: 'Units of measure',
    title_ar: 'وحدات القياس',
    module: 'uom',
    kind: 'master',
    table: 'uom_units',
    permission_view: 'uom.unit.view',
    import: false,
    upsert: false,
    natural_key: ['code'],
    order_by: 'code',
    columns: [
      text('code', 'الرمز', 'KG', { max: 30 }),
      text('name', 'الاسم', 'Kilogram', { max: 100 }),
      ro('symbol', 'الرمز المختصر'),
      ro('factor_to_category_base', 'المعامل للوحدة الأساسية', 'number'),
      ro('decimal_places', 'الخانات العشرية', 'integer'),
      ro('allow_fractional', 'يقبل الكسور'),
      ro('is_active', 'فعّال'),
    ],
  },
  {
    key: 'promotions',
    title: 'Promotions',
    title_ar: 'العروض',
    module: 'promotions',
    kind: 'master',
    table: 'prm_promotions',
    permission_view: 'promotion.view',
    import: false,
    upsert: false,
    natural_key: ['code', 'version_no'],
    order_by: 'code',
    columns: [
      text('code', 'الرمز', 'PRM-1', { max: 60 }),
      ro('version_no', 'الإصدار', 'integer'),
      ro('name_ar', 'الاسم عربي'),
      ro('name_en', 'الاسم إنجليزي'),
      ro('promo_type', 'النوع'),
      ro('status', 'الحالة'),
      ro('priority', 'الأولوية', 'integer'),
      ro('valid_from', 'يبدأ', 'datetime'),
      ro('valid_to', 'ينتهي', 'datetime'),
      ro('requires_coupon', 'يتطلب كوبون'),
    ],
  },
  {
    key: 'gift-cards',
    title: 'Gift cards',
    title_ar: 'بطاقات الهدايا',
    module: 'loyalty',
    kind: 'transaction',
    table: 'loy_gift_cards',
    permission_view: 'giftcard.view',
    import: false,
    upsert: false,
    sensitive: true,
    natural_key: ['card_number'],
    order_by: 'issued_at',
    date_column: 'issued_at',
    branch_column: 'issue_branch_id',
    columns: [
      text('card_number', 'رقم البطاقة', '1234567890123456', { max: 16 }),
      ro('status', 'الحالة'),
      ro('balance', 'الرصيد', 'money'),
      ro('initial_amount', 'المبلغ الأولي', 'money'),
      ro('currency_code', 'العملة'),
      ro('is_promotional', 'ترويجية'),
      ro('issued_at', 'تاريخ الإصدار', 'datetime'),
      ro('expires_at', 'تاريخ الانتهاء', 'datetime'),
    ],
  },
  {
    key: 'stock-movements',
    title: 'Stock movements ledger',
    title_ar: 'سجل حركات المخزون',
    module: 'inventory',
    kind: 'transaction',
    table: 'inv_stock_movements',
    permission_view: 'inv.movement.view',
    import: false,
    upsert: false,
    natural_key: ['id'],
    order_by: 'created_at',
    date_column: 'created_at',
    branch_column: 'branch_id',
    columns: [
      ro('created_at', 'التاريخ', 'datetime'),
      BRANCH_REF(),
      ref(
        'warehouse_code',
        'warehouse_id',
        'warehouses',
        'code',
        'المستودع',
        'WH-01',
        { max: 30 },
      ),
      ref('item_sku', 'item_id', 'inv_items', 'sku', 'الصنف (SKU)', 'IT-0001', {
        max: 64,
      }),
      ro('movement_type', 'نوع الحركة'),
      ro('qty_signed', 'الكمية (بالوحدة الأساسية)', 'number'),
      ref(
        'uom_code',
        'uom_entered_id',
        'uom_units',
        'code',
        'الوحدة المدخلة',
        'KG',
        { max: 30 },
      ),
      ro('qty_entered', 'الكمية المدخلة', 'number'),
      ro('unit_cost', 'تكلفة الوحدة', 'money'),
      ro('total_cost', 'إجمالي التكلفة', 'money'),
      ro('source_type', 'المصدر'),
    ],
  },
  {
    key: 'pos-shifts',
    title: 'POS shifts',
    title_ar: 'ورديات نقاط البيع',
    module: 'pos',
    kind: 'transaction',
    table: 'ses_shifts',
    permission_view: 'ses.shift.view',
    import: false,
    upsert: false,
    natural_key: ['id'],
    order_by: 'opened_at',
    date_column: 'business_date',
    branch_column: 'branch_id',
    columns: [
      BRANCH_REF(),
      ro('business_date', 'يوم العمل', 'date'),
      ro('status', 'الحالة'),
      ro('opened_at', 'فُتحت', 'datetime'),
      ro('closed_at', 'أُغلقت', 'datetime'),
    ],
  },
  {
    key: 'pos-payments',
    title: 'POS payments',
    title_ar: 'مدفوعات نقاط البيع',
    module: 'pos',
    kind: 'transaction',
    table: 'pos_payments',
    permission_view: 'pos.invoice.view',
    import: false,
    upsert: false,
    natural_key: ['id'],
    order_by: 'created_at',
    date_column: 'created_at',
    branch_column: 'branch_id',
    columns: [
      ro('created_at', 'التاريخ', 'datetime'),
      BRANCH_REF(),
      ro('method', 'طريقة الدفع'),
      ro('amount', 'المبلغ', 'money'),
      ro('tip_amount', 'البقشيش', 'money'),
      ro('currency_code', 'العملة'),
      ro('status', 'الحالة'),
      ro('reference', 'المرجع'),
    ],
  },
  {
    key: 'leave-ledger',
    title: 'Leave ledger',
    title_ar: 'سجل الإجازات',
    module: 'attendance',
    kind: 'transaction',
    table: 'att_leave_ledger',
    permission_view: 'att.leave_ledger.view',
    import: false,
    upsert: false,
    sensitive: true,
    natural_key: ['id'],
    order_by: 'created_at',
    date_column: 'created_at',
    columns: [
      ref(
        'employee_code',
        'employee_id',
        'hr_employees',
        'employee_code',
        'رقم الموظف',
        'EMP-0001',
        { max: 30 },
      ),
      ref(
        'leave_type_code',
        'leave_type_id',
        'att_leave_types',
        'code',
        'نوع الإجازة',
        'ANNUAL',
        { max: 30 },
      ),
      ro('year', 'السنة', 'integer'),
      ro('transaction_type', 'نوع الحركة'),
      ro('amount_days', 'الأيام', 'number'),
      ro('balance_after', 'الرصيد بعد', 'number'),
      ro('reason', 'السبب'),
      ro('created_at', 'التاريخ', 'datetime'),
    ],
  },
  {
    key: 'leave-balances',
    title: 'Leave entitlements and usage',
    title_ar: 'أرصدة الإجازات',
    module: 'attendance',
    kind: 'transaction',
    table: 'att_leave_entitlements',
    permission_view: 'att.leave_ledger.view',
    import: false,
    upsert: false,
    sensitive: true,
    natural_key: ['employee_code', 'leave_type_code', 'year'],
    order_by: 'year',
    columns: [
      ref(
        'employee_code',
        'employee_id',
        'hr_employees',
        'employee_code',
        'رقم الموظف',
        'EMP-0001',
        { max: 30 },
      ),
      ref(
        'leave_type_code',
        'leave_type_id',
        'att_leave_types',
        'code',
        'نوع الإجازة',
        'ANNUAL',
        { max: 30 },
      ),
      ro('year', 'السنة', 'integer'),
      ro('allocated_days', 'المخصص', 'number'),
      ro('used_days', 'المستخدم', 'number'),
    ],
  },
  {
    key: 'recipes',
    title: 'Recipes',
    title_ar: 'الوصفات',
    module: 'recipes',
    kind: 'master',
    table: 'rcp_recipes',
    permission_view: 'rcp.recipe.view',
    import: false,
    upsert: false,
    natural_key: ['id'],
    order_by: 'name',
    branch_column: 'branch_id',
    columns: [
      text('name', 'الاسم', 'Classic burger'),
      ro('recipe_type', 'النوع'),
      ro('status', 'الحالة'),
      BRANCH_REF(),
    ],
  },
];

/* N3_EXPORTS: overrides of R1 entities, then the new entities */
for (const entity of DATA_ENTITIES) {
  const override = N3_OVERRIDES[entity.key];

  if (override) Object.assign(entity, override);
}

DATA_ENTITIES.push(...N3_ENTITIES);
DATA_ENTITIES.push(...T1_ENTITIES);

export const DATA_ENTITY_MAP: ReadonlyMap<string, DataEntityDef> = new Map(
  DATA_ENTITIES.map((entity) => [entity.key, entity]),
);

/* entities of the existing service-based exporters / importers that are personal or financial */
export const SENSITIVE_SERVICE_KEYS: readonly string[] = [
  'employees',
  'payroll-runs',
  'customers',
  'journal-entries',
  'supplier-payments',
  'journal-opening-balances',
];
