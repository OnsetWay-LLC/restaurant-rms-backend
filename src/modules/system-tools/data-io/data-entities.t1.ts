import type {
  DataEntityDef,
  EntityColumn,
  EntityColumnType,
} from './data-entities';

/*
 * T1_REPORTS_IO: the master data that had no import / export yet.
 * Table-driven like data-entities.n3.ts (template, export with readable
 * codes, dry-run, all-or-nothing commit, coverage matrix): appended to
 * DATA_ENTITIES by data-entities.ts. The service based ones (opening stock,
 * journal opening balances) are in ../import/importers.t1.ts.
 */

const CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;

function c(
  name: string,
  type: EntityColumnType,
  ar: string,
  example = '',
  extra: Partial<EntityColumn> = {},
): EntityColumn {
  const numeric = type === 'integer' || type === 'decimal';

  return {
    name,
    db: name,
    type,
    ar,
    desc: ar,
    example,
    ...(type === 'text' || type === 'ref' ? { max: 150 } : {}),
    ...(type === 'decimal' ? { scale: 4 } : {}),
    ...(numeric
      ? { xlsx: type === 'integer' ? ('integer' as const) : ('money' as const) }
      : {}),
    ...extra,
  };
}

function ro(
  name: string,
  ar: string,
  xlsx?: EntityColumn['xlsx'],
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

function refCol(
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

const branchRef = (
  required: boolean,
  name = 'branch_code',
  db = 'branch_id',
): EntityColumn =>
  refCol(name, db, 'branches', 'code', 'رمز الفرع', 'BR-01', {
    required,
    max: 30,
  });

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

export const T1_ENTITIES: DataEntityDef[] = [
  /* ------------------------------ inventory -------------------------- */
  {
    key: 'warehouse-locations',
    title: 'Warehouse locations (shelves)',
    title_ar: 'مواقع المستودعات (الرفوف)',
    module: 'inventory',
    kind: 'master',
    table: 'whs_locations',
    permission_view: 'inv.warehouse.view',
    permission_import: 'inv.warehouse.update',
    import: true,
    upsert: true,
    natural_key: ['warehouse_code', 'code'],
    order_by: 'code',
    depends_on: ['warehouses'],
    columns: [
      refCol(
        'warehouse_code',
        'warehouse_id',
        'warehouses',
        'code',
        'رمز المستودع (موجود مسبقاً)',
        'WH-01',
        { required: true, max: 30 },
      ),
      c('code', 'text', 'رمز الموقع / الرف', 'A-01', {
        required: true,
        max: 30,
      }),
      c('name', 'text', 'اسم الموقع', 'Aisle A shelf 1', {
        required: true,
        max: 100,
      }),
      c('is_active', 'boolean', 'فعّال', 'true'),
    ],
  },
  /* ------------------------------ menu ------------------------------- */
  {
    key: 'menu-item-modifier-groups',
    title: 'Menu items - modifier groups',
    title_ar: 'ربط الأصناف بمجموعات الإضافات',
    module: 'menu',
    kind: 'master',
    table: 'mnu_item_modifier_groups',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.item.update',
    import: true,
    upsert: true,
    natural_key: ['item_sku', 'modifier_group_name'],
    order_by: 'display_order',
    depends_on: ['menu-items', 'modifier-groups'],
    columns: [
      refCol(
        'item_sku',
        'item_id',
        'mnu_items',
        'sku',
        'رمز الصنف SKU (موجود مسبقاً)',
        'BRG-001',
        { required: true, max: 60 },
      ),
      refCol(
        'modifier_group_name',
        'modifier_group_id',
        'mnu_modifier_groups',
        'name',
        'اسم مجموعة الإضافات (موجودة مسبقاً)',
        'Sauces',
        { required: true, max: 120 },
      ),
      c('display_order', 'integer', 'ترتيب العرض', '1', {
        min: 0,
        maxValue: 10000,
      }),
    ],
  },
  {
    key: 'menu-item-barcodes',
    title: 'Menu item barcodes',
    title_ar: 'باركودات أصناف المنيو',
    module: 'menu',
    kind: 'master',
    table: 'mnu_item_barcodes',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.item.update',
    import: true,
    upsert: true,
    natural_key: ['barcode'],
    order_by: 'barcode',
    depends_on: ['menu-items'],
    columns: [
      refCol(
        'item_sku',
        'item_id',
        'mnu_items',
        'sku',
        'رمز الصنف SKU (موجود مسبقاً)',
        'BRG-001',
        { required: true, max: 60 },
      ),
      c('barcode', 'text', 'الباركود', '6221031234567', {
        required: true,
        max: 60,
      }),
      c('barcode_type', 'text', 'نوع الباركود (ean13 افتراضياً)', 'ean13', {
        max: 20,
      }),
      c('is_primary', 'boolean', 'الباركود الأساسي', 'true'),
    ],
  },
  {
    key: 'purchasing-item-barcodes',
    title: 'Purchasing barcodes (item pack / supplier item)',
    title_ar: 'باركودات المشتريات (عبوة الصنف / صنف المورد)',
    module: 'purchasing',
    kind: 'master',
    table: 'pur_item_barcodes',
    permission_view: 'pur.barcode.scan',
    permission_import: 'pur.barcode.manage',
    import: true,
    upsert: true,
    natural_key: ['barcode', 'supplier_code'],
    order_by: 'barcode',
    requires_tables: ['pur_item_barcodes'],
    columns: [
      c('barcode', 'text', 'الباركود', '6221031234567', {
        required: true,
        max: 60,
      }),
      c('barcode_type', 'text', 'نوع الباركود (ean13 افتراضياً)', 'ean13', {
        max: 20,
      }),
      refCol(
        'item_sku',
        'item_id',
        'inv_items',
        'sku',
        'رمز الصنف SKU (موجود مسبقاً)',
        'IT-0001',
        { required: true, max: 64 },
      ),
      refCol(
        'uom_code',
        'uom_id',
        'uom_units',
        'code',
        'وحدة العبوة (موجودة مسبقاً)',
        'BOX',
        { required: true, max: 30 },
      ),
      refCol(
        'supplier_code',
        'supplier_id',
        'pur_suppliers',
        'code',
        'رمز المورد (فارغ = باركود عبوة الصنف لأي مورد)',
        'SUP-001',
        { max: 20 },
      ),
      c('is_primary', 'boolean', 'الباركود الأساسي', 'true'),
    ],
  },
  {
    key: 'menu-item-tax-groups',
    title: 'Menu items - tax group per channel',
    title_ar: 'مجموعة ضريبة الصنف حسب القناة',
    module: 'menu',
    kind: 'master',
    table: 'mnu_item_tax_groups',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.price.configure',
    import: true,
    upsert: true,
    natural_key: ['item_sku', 'channel'],
    order_by: 'channel',
    depends_on: ['menu-items'],
    columns: [
      refCol(
        'item_sku',
        'item_id',
        'mnu_items',
        'sku',
        'رمز الصنف SKU (موجود مسبقاً)',
        'BRG-001',
        { required: true, max: 60 },
      ),
      c('channel', 'enum', 'القناة', 'dine_in', {
        required: true,
        values: CHANNELS,
      }),
      c('tax_group_code', 'text', 'رمز مجموعة الضريبة', 'GS16', {
        required: true,
        max: 40,
      }),
    ],
  },
  /* ------------------------------ tax -------------------------------- */
  {
    key: 'tax-exemption-reasons',
    title: 'Tax exemption reasons',
    title_ar: 'أسباب الإعفاء الضريبي',
    module: 'tax',
    kind: 'master',
    table: 'tax_exemption_reasons',
    permission_view: 'tax.exemption.view',
    permission_import: 'tax.config.configure',
    import: true,
    upsert: true,
    natural_key: ['code'],
    order_by: 'sort_order',
    columns: [
      c('code', 'text', 'الرمز', 'DIPLOMAT', { required: true, max: 40 }),
      c('name', 'text', 'الاسم', 'Diplomatic exemption', { required: true }),
      c('requires_certificate', 'boolean', 'يتطلب شهادة إعفاء', 'true'),
      c('requires_attachment', 'boolean', 'يتطلب مرفقاً', 'false'),
      c('is_active', 'boolean', 'فعّال', 'true'),
      c('sort_order', 'integer', 'الترتيب', '10', { min: 0, maxValue: 100000 }),
    ],
  },
  {
    key: 'tax-rates',
    title: 'Tax rates',
    title_ar: 'نسب الضريبة',
    module: 'tax',
    kind: 'master',
    table: 'tax_rates',
    permission_view: 'tax.config.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'A tax rate is dated and audited: changing one closes the previous rate and writes the tax configuration audit. Use the tax configuration screen.',
      ar: 'نسبة الضريبة مؤرخة ومدقّقة: تعديلها يغلق النسبة السابقة ويسجّل في سجل تدقيق إعدادات الضريبة، لذلك تُدار من شاشة إعدادات الضريبة.',
    },
    natural_key: ['tax_group_code', 'country_code', 'effective_from'],
    order_by: 'effective_from',
    columns: [
      refCol(
        'tax_group_code',
        'tax_group_id',
        'tax_groups',
        'code',
        'رمز مجموعة الضريبة',
        'GS16',
        { max: 40 },
      ),
      ro('country_code', 'الدولة'),
      ro('rate_value', 'النسبة', 'number'),
      ro('effective_from', 'ساري من', 'date'),
      ro('effective_to', 'ساري حتى', 'date'),
      ro('cancelled_at', 'تاريخ الإلغاء', 'datetime'),
    ],
  },
  /* ------------------------------ CRM / sales ------------------------ */
  {
    key: 'crm-vip-tiers',
    title: 'VIP tiers',
    title_ar: 'مستويات كبار العملاء',
    module: 'crm',
    kind: 'master',
    table: 'crm_vip_tiers',
    permission_view: 'crm.vip.view',
    permission_import: 'crm.vip.configure',
    import: true,
    upsert: true,
    natural_key: ['tier_code'],
    order_by: 'priority',
    columns: [
      c('tier_code', 'text', 'رمز المستوى', 'GOLD', {
        required: true,
        max: 30,
      }),
      c('name', 'text', 'اسم المستوى', 'Gold', { required: true, max: 100 }),
      c('min_spend_threshold', 'decimal', 'حد الإنفاق الأدنى', '1000', {
        min: 0,
        maxValue: 100000000,
      }),
      c('min_visit_count', 'integer', 'حد الزيارات الأدنى', '10', {
        min: 0,
        maxValue: 100000,
      }),
      c('evaluation_window_days', 'integer', 'نافذة التقييم (أيام)', '365', {
        min: 1,
        maxValue: 3650,
      }),
      c('demotion_grace_days', 'integer', 'مهلة التخفيض (أيام)', '30', {
        min: 0,
        maxValue: 3650,
      }),
      c('priority', 'integer', 'الأولوية', '1', {
        required: true,
        min: 0,
        maxValue: 1000,
      }),
      c('is_active', 'boolean', 'فعّال', 'true'),
    ],
  },
  {
    key: 'sales-price-agreements',
    title: 'Customer price agreements',
    title_ar: 'اتفاقيات أسعار العملاء',
    module: 'sales',
    kind: 'master',
    table: 'sal_price_agreements',
    permission_view: 'sal.price_agreement.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'A price agreement goes through approval and is checked against the base price and margin; create it on the price agreements screen so the approval is recorded.',
      ar: 'اتفاقية السعر تمر بالموافقة وتُفحص مقابل السعر الأساسي والهامش؛ تُنشأ من شاشة اتفاقيات الأسعار حتى تُسجَّل الموافقة.',
    },
    natural_key: ['customer_no', 'item_sku', 'valid_from'],
    order_by: 'valid_from',
    columns: [
      refCol(
        'customer_no',
        'customer_id',
        'sal_customers',
        'customer_no',
        'رقم العميل',
        'C-000001',
        { max: 30 },
      ),
      refCol(
        'item_sku',
        'item_id',
        'mnu_items',
        'sku',
        'رمز الصنف',
        'BRG-001',
        { max: 60 },
      ),
      ro('agreed_price', 'السعر المتفق عليه', 'money'),
      ro('base_price_at_creation', 'السعر الأساسي وقت الإنشاء', 'money'),
      ro('valid_from', 'ساري من', 'date'),
      ro('valid_to', 'ساري حتى', 'date'),
      ro('status', 'الحالة'),
    ],
  },
  /* ------------------------------ accounting ------------------------- */
  {
    key: 'fixed-asset-categories',
    title: 'Fixed asset categories',
    title_ar: 'فئات الأصول الثابتة',
    module: 'accounting',
    kind: 'master',
    table: 'acc_fa_categories',
    permission_view: 'acc.fixed_asset.view',
    permission_import: 'acc.fixed_asset.configure',
    import: true,
    upsert: true,
    natural_key: ['book_branch_code', 'code'],
    branch_column: 'book_branch_id',
    order_by: 'code',
    depends_on: ['chart-of-accounts'],
    columns: [
      refCol(
        'book_branch_code',
        'book_branch_id',
        'branches',
        'code',
        'رمز الفرع صاحب الدفتر',
        'BR-01',
        { required: true, max: 30 },
      ),
      c('code', 'text', 'رمز الفئة', 'EQUIP', { required: true, max: 40 }),
      c('name_ar', 'text', 'الاسم بالعربية', 'معدات المطبخ', {
        required: true,
        max: 200,
      }),
      c('name_en', 'text', 'الاسم بالإنجليزية', 'Kitchen equipment', {
        max: 200,
      }),
      c('default_method', 'enum', 'طريقة الإهلاك', 'straight_line', {
        values: ['straight_line', 'declining_balance'],
      }),
      c('default_life_months', 'integer', 'العمر الافتراضي بالأشهر', '60', {
        min: 1,
        maxValue: 1200,
      }),
      {
        ...refCol(
          'asset_account_code',
          'asset_account_id',
          'acc_accounts',
          'code',
          'رمز حساب الأصل',
          '1201',
          { required: true, max: 20 },
        ),
        ref: {
          table: 'acc_accounts',
          key: 'code',
          scope: { rowColumn: 'book_branch_code', refColumn: 'book_branch_id' },
        },
      },
      {
        ...refCol(
          'accumulated_account_code',
          'accumulated_account_id',
          'acc_accounts',
          'code',
          'رمز حساب مجمع الإهلاك',
          '1202',
          { required: true, max: 20 },
        ),
        ref: {
          table: 'acc_accounts',
          key: 'code',
          scope: { rowColumn: 'book_branch_code', refColumn: 'book_branch_id' },
        },
      },
      {
        ...refCol(
          'expense_account_code',
          'expense_account_id',
          'acc_accounts',
          'code',
          'رمز حساب مصروف الإهلاك',
          '5301',
          { required: true, max: 20 },
        ),
        ref: {
          table: 'acc_accounts',
          key: 'code',
          scope: { rowColumn: 'book_branch_code', refColumn: 'book_branch_id' },
        },
      },
      {
        ...refCol(
          'gain_loss_account_code',
          'gain_loss_account_id',
          'acc_accounts',
          'code',
          'رمز حساب أرباح / خسائر الاستبعاد',
          '4901',
          { max: 20 },
        ),
        ref: {
          table: 'acc_accounts',
          key: 'code',
          scope: { rowColumn: 'book_branch_code', refColumn: 'book_branch_id' },
        },
      },
      c('is_active', 'boolean', 'فعّال', 'true'),
    ],
  },
  /* ------------------------------ attendance ------------------------- */
  {
    key: 'attendance-shift-templates',
    title: 'Shift templates',
    title_ar: 'قوالب الورديات',
    module: 'attendance',
    kind: 'master',
    table: 'att_shift_templates',
    permission_view: 'att.shift.view',
    permission_import: 'att.shift_template.configure',
    import: true,
    upsert: true,
    natural_key: ['branch_code', 'name'],
    branch_column: 'branch_id',
    order_by: 'name',
    columns: [
      branchRef(true),
      c('name', 'text', 'اسم الوردية', 'Morning', { required: true, max: 100 }),
      c('start_time', 'text', 'بداية الوردية HH:MM', '08:00', {
        required: true,
        max: 8,
      }),
      c('end_time', 'text', 'نهاية الوردية HH:MM', '16:00', {
        required: true,
        max: 8,
      }),
      c(
        'days_of_week',
        'list',
        'أيام العمل (0=الأحد ... 6=السبت) مفصولة بفاصلة',
        '0,1,2,3,4',
        { values: ['0', '1', '2', '3', '4', '5', '6'] },
      ),
      c('standard_minutes', 'integer', 'دقائق الدوام القياسي', '480', {
        required: true,
        min: 1,
        maxValue: 1440,
      }),
      c('break_type', 'enum', 'نوع الاستراحة', 'unpaid', {
        values: ['paid', 'unpaid'],
      }),
      c('break_max_minutes', 'integer', 'أقصى دقائق الاستراحة', '30', {
        min: 0,
        maxValue: 600,
      }),
      c('late_grace_minutes', 'integer', 'مهلة التأخير (دقائق)', '10', {
        min: 0,
        maxValue: 240,
      }),
      c(
        'early_leave_grace_minutes',
        'integer',
        'مهلة الانصراف المبكر (دقائق)',
        '10',
        { min: 0, maxValue: 240 },
      ),
      c('is_active', 'boolean', 'فعّال', 'true'),
    ],
    derive: (values) => {
      const start = values.start_time;
      const end = values.end_time;

      if (typeof start === 'string' && !TIME_RE.test(start))
        return { error: 'start_time must be HH:MM (24 hours).' };
      if (typeof end === 'string' && !TIME_RE.test(end))
        return { error: 'end_time must be HH:MM (24 hours).' };

      return {};
    },
  },
];
