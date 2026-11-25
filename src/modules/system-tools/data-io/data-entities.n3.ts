import type {
  DataEntityDef,
  EntityColumn,
  EntityColumnType,
} from './data-entities';

/*
 * N3_EXPORTS: the data entities that were missing from the R1 registry,
 * plus the overrides that turn the export-only masters into full
 * export + import entities through their module service
 * (service_import = the importer lives in import/importers.n3.ts).
 * data-entities.ts merges both lists; nothing here changes an R1 entity
 * unless it is listed in N3_OVERRIDES.
 *
 * Adding the next entity (the owner will send more screenshots): append one
 * object below (table, columns, permissions); the template, export,
 * validate, commit, coverage matrix and report catalog pick it up with no
 * other code.
 */

const STATUS_ACTIVE = ['active', 'inactive'] as const;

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
  required = false,
  name = 'branch_code',
  db = 'branch_id',
): EntityColumn =>
  refCol(name, db, 'branches', 'code', 'رمز الفرع', 'BR-01', {
    required,
    max: 30,
  });

const num = (value: unknown): number =>
  typeof value === 'number' ? value : Number(value);

const CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;
const STAGES = [
  'receiving',
  'storage',
  'prep',
  'cooking',
  'service',
  'expiry',
] as const;

/* a cost-centre tree: the level follows the parent (max 8) */
function levelFromParent(
  parentColumn: string,
  levelColumn: string,
  max: number,
): DataEntityDef['derive'] {
  return (values, refRow) => {
    const parentId = values[parentColumn];

    if (typeof parentId !== 'string') {
      return { set: { [levelColumn]: 1 } };
    }

    const table =
      parentColumn === 'parent_cost_center_id'
        ? 'org_cost_centers'
        : 'acc_cost_centers';
    const parent = refRow(table, parentId);
    const level = parent ? num(parent[levelColumn]) + 1 : 1;

    return level > max
      ? { error: `Cost centres can be at most ${String(max)} levels deep.` }
      : { set: { [levelColumn]: level } };
  };
}

export const N3_ENTITIES: DataEntityDef[] = [
  /* ------------------------------ security --------------------------- */
  {
    key: 'users',
    title: 'Users',
    title_ar: 'المستخدمون',
    module: 'security',
    kind: 'master',
    table: 'sec_users',
    permission_view: 'sec.user.view',
    import: false,
    upsert: false,
    service_import: true,
    sensitive: true,
    natural_key: ['username'],
    order_by: 'username',
    branch_column: 'default_branch_id',
    columns: [
      c('username', 'text', 'اسم الدخول', 'ahmad.ali', { max: 100 }),
      c('full_name', 'text', 'الاسم الكامل', 'Ahmad Ali', { max: 200 }),
      c('email', 'text', 'البريد الإلكتروني', 'ahmad@example.com', {
        max: 255,
      }),
      c('phone', 'text', 'الهاتف', '0791234567', { max: 30 }),
      branchRef(false, 'default_branch_code', 'default_branch_id'),
      refCol(
        'employee_code',
        'employee_id',
        'hr_employees',
        'employee_code',
        'رقم الموظف',
        'EMP-0001',
        { readonly: true },
      ),
      ro('locale_code', 'اللغة'),
      ro('status', 'الحالة'),
      ro('mfa_enabled', 'التحقق الثنائي'),
      ro('last_login_at', 'آخر دخول', 'datetime'),
      ro('created_at', 'تاريخ الإنشاء', 'datetime'),
    ],
  },
  {
    key: 'roles',
    title: 'Roles',
    title_ar: 'الأدوار',
    module: 'security',
    kind: 'master',
    table: 'sec_roles',
    permission_view: 'sec.permission.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'Roles carry permission sets, segregation-of-duty rules and inheritance; manage them in the roles screen (clone / edit permissions).',
      ar: 'الأدوار مرتبطة بالصلاحيات وقواعد فصل المهام والوراثة؛ تُدار من شاشة الأدوار (نسخ / تعديل الصلاحيات).',
    },
    natural_key: ['code'],
    order_by: 'code',
    columns: [
      c('code', 'text', 'رمز الدور', 'CASHIER', { max: 100 }),
      c('name', 'text', 'اسم الدور', 'Cashier', { max: 150 }),
      ro('description', 'الوصف'),
      ro('is_system_role', 'دور نظام'),
      ro('is_active', 'فعّال'),
    ],
  },
  /* ------------------------------ organisation ----------------------- */
  {
    key: 'restaurant-profile',
    title: 'Restaurant profile',
    title_ar: 'ملف المطعم',
    module: 'organization',
    kind: 'master',
    table: 'restaurant_profile',
    permission_view: 'org.restaurant.view',
    import: false,
    upsert: false,
    service_import: true,
    natural_key: ['name'],
    order_by: 'name',
    columns: [
      c('name', 'text', 'اسم المطعم', 'Onset Way Restaurant'),
      c('legal_name', 'text', 'الاسم القانوني', 'Onset Way Ltd', { max: 200 }),
      c('email', 'text', 'البريد الإلكتروني', 'info@example.com', { max: 255 }),
      c('phone', 'text', 'الهاتف', '+96265550000', { max: 30 }),
      c(
        'commercial_registration_number',
        'text',
        'رقم السجل التجاري',
        '987654',
        { max: 100 },
      ),
      c('tax_number', 'text', 'الرقم الضريبي', '123456789', { max: 100 }),
      c('country_code', 'text', 'الدولة', 'JO', { max: 2 }),
      c('currency_code', 'text', 'العملة', 'JOD', { max: 3 }),
      c('timezone', 'text', 'المنطقة الزمنية', 'Asia/Amman', { max: 100 }),
    ],
  },
  {
    key: 'cost-centers',
    title: 'Cost centres (organisation tree)',
    title_ar: 'مراكز التكلفة (شجرة المنشأة)',
    module: 'organization',
    kind: 'master',
    table: 'org_cost_centers',
    permission_view: 'org.cost_center.view',
    permission_import: 'org.cost_center.manage',
    import: true,
    upsert: true,
    requires_tables: ['org_cost_centers'],
    natural_key: ['branch_code', 'code'],
    branch_column: 'branch_id',
    order_by: 'code',
    columns: [
      branchRef(true),
      c('code', 'text', 'رمز مركز التكلفة', 'CC-KITCHEN', {
        required: true,
        max: 30,
      }),
      c('name_ar', 'text', 'الاسم بالعربية', 'المطبخ', {
        required: true,
        max: 200,
      }),
      c('name_en', 'text', 'الاسم بالإنجليزية', 'Kitchen', { max: 200 }),
      {
        ...refCol(
          'parent_code',
          'parent_cost_center_id',
          'org_cost_centers',
          'code',
          'رمز المركز الأب (موجود مسبقاً، في نفس الفرع)',
          'CC-OPS',
        ),
        ref: {
          table: 'org_cost_centers',
          key: 'code',
          scope: { rowColumn: 'branch_code', refColumn: 'branch_id' },
        },
      },
      c('description', 'text', 'الوصف', '', { max: 500 }),
      c('status', 'enum', 'الحالة', 'active', {
        values: STATUS_ACTIVE,
        desc: 'الحالة (active | inactive)',
      }),
    ],
    derive: levelFromParent('parent_cost_center_id', 'level', 8),
  },
  /* ------------------------------ uom -------------------------------- */
  {
    key: 'uom-categories',
    title: 'Units of measure - categories',
    title_ar: 'فئات وحدات القياس',
    module: 'uom',
    kind: 'master',
    table: 'uom_categories',
    permission_view: 'uom.category.view',
    import: false,
    upsert: false,
    service_import: true,
    natural_key: ['code'],
    order_by: 'code',
    columns: [
      c('code', 'text', 'رمز الفئة', 'WEIGHT', { max: 30 }),
      c('name', 'text', 'اسم الفئة', 'Weight', { max: 100 }),
      ro('dimension', 'البعد'),
      ro('is_system_defined', 'فئة نظام'),
      ro('is_active', 'فعّال'),
    ],
  },
  /* ------------------------------ menu prices ------------------------ */
  {
    key: 'menu-branch-prices',
    title: 'Menu prices per branch and channel',
    title_ar: 'أسعار المنيو حسب الفرع والقناة',
    module: 'menu',
    kind: 'master',
    table: 'mnu_item_branch_prices',
    permission_view: 'mnu.item.view',
    permission_import: 'mnu.price.configure',
    import: true,
    upsert: true,
    natural_key: ['item_sku', 'branch_code', 'channel'],
    branch_column: 'branch_id',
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
      branchRef(true),
      c('channel', 'enum', 'القناة', 'delivery', {
        required: true,
        values: CHANNELS,
        desc: 'القناة (dine_in | takeaway | delivery | drive_thru | kiosk | qr_order)',
      }),
      c('price', 'decimal', 'السعر (أكبر من صفر)', '3.750', {
        required: true,
        min: 0.001,
        maxValue: 1000000,
      }),
    ],
  },
  {
    key: 'menu-channel-prices',
    title: 'Menu prices per channel',
    title_ar: 'أسعار المنيو حسب القناة',
    module: 'menu',
    kind: 'master',
    table: 'mnu_item_channel_prices',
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
      c('channel', 'enum', 'القناة', 'delivery', {
        required: true,
        values: CHANNELS,
        desc: 'القناة (dine_in | takeaway | delivery | drive_thru | kiosk | qr_order)',
      }),
      c('price', 'decimal', 'السعر (أكبر من صفر)', '3.500', {
        required: true,
        min: 0.001,
        maxValue: 1000000,
      }),
    ],
  },
  {
    key: 'delivery-price-lists',
    title: 'Delivery platform price lists',
    title_ar: 'قوائم أسعار منصات التوصيل',
    module: 'delivery',
    kind: 'master',
    table: 'dlv_price_lists',
    permission_view: 'delivery.price_list.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'A price list is generated from the menu with a mark-up and published with a version; use the price-list screen (generate / publish).',
      ar: 'قائمة الأسعار تُولَّد من المنيو بنسبة زيادة وتُنشر بإصدار؛ استخدم شاشة قوائم الأسعار (توليد / نشر).',
    },
    natural_key: ['name', 'version_no'],
    order_by: 'name',
    branch_column: 'branch_id',
    columns: [
      c('name', 'text', 'الاسم', 'Talabat prices'),
      branchRef(),
      refCol(
        'provider_code',
        'provider_id',
        'dlv_providers',
        'code',
        'رمز المنصة',
        'talabat',
        { readonly: true },
      ),
      ro('markup_mode', 'نوع الزيادة'),
      ro('markup_percent', 'نسبة الزيادة', 'number'),
      ro('markup_amount', 'مبلغ الزيادة', 'money'),
      ro('currency_code', 'العملة'),
      ro('status', 'الحالة'),
      ro('version_no', 'الإصدار', 'integer'),
      ro('effective_from', 'ساري من', 'date'),
    ],
  },
  /* ------------------------------ quality / waste -------------------- */
  {
    key: 'waste-reasons',
    title: 'Waste reasons',
    title_ar: 'أسباب الهدر',
    module: 'quality',
    kind: 'master',
    table: 'qlt_waste_reasons',
    permission_view: 'qlt.waste_reason.view',
    permission_import: 'qlt.waste_reason.configure',
    import: true,
    upsert: true,
    natural_key: ['code'],
    order_by: 'sort_order',
    columns: [
      c('code', 'text', 'رمز السبب', 'EXPIRED', { required: true, max: 40 }),
      c('name_ar', 'text', 'الاسم بالعربية', 'منتهي الصلاحية', {
        required: true,
      }),
      c('name_en', 'text', 'الاسم بالإنجليزية', 'Expired', { required: true }),
      c('stages', 'list', 'المراحل مفصولة بفاصلة', 'storage,expiry', {
        required: true,
        values: STAGES,
        desc: 'المراحل: receiving | storage | prep | cooking | service | expiry (مفصولة بفاصلة)',
      }),
      c('is_active', 'boolean', 'فعّال', 'true'),
      c('sort_order', 'integer', 'الترتيب', '10', { min: 0, maxValue: 100000 }),
    ],
  },
  {
    key: 'waste-records',
    title: 'Waste records',
    title_ar: 'سجلات الهدر',
    module: 'quality',
    kind: 'transaction',
    table: 'qlt_waste_logs',
    permission_view: 'qlt.waste_log.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'A waste record moves stock out of a batch, posts its cost and goes through approval; record it on the waste screen (or by the POS waste log).',
      ar: 'سجل الهدر يُخرج مخزوناً من دفعة ويرحّل تكلفته ويمر بالاعتماد؛ يُسجَّل من شاشة الهدر (أو من سجل الهدر في نقاط البيع).',
    },
    natural_key: ['id'],
    order_by: 'business_date',
    date_column: 'business_date',
    branch_column: 'branch_id',
    columns: [
      ro('business_date', 'تاريخ العمل', 'date'),
      branchRef(),
      refCol(
        'warehouse_code',
        'warehouse_id',
        'warehouses',
        'code',
        'المستودع',
        'WH-01',
        { max: 30 },
      ),
      refCol(
        'item_sku',
        'item_id',
        'inv_items',
        'sku',
        'الصنف (SKU)',
        'IT-0001',
        { max: 64 },
      ),
      ro('stage', 'المرحلة'),
      refCol(
        'reason_code',
        'reason_id',
        'qlt_waste_reasons',
        'code',
        'سبب الهدر',
        'EXPIRED',
        { max: 40 },
      ),
      ro('qty', 'الكمية', 'number'),
      refCol('uom_code', 'uom_id', 'uom_units', 'code', 'الوحدة', 'KG', {
        max: 30,
      }),
      ro('unit_cost', 'تكلفة الوحدة', 'money'),
      ro('cost_value', 'قيمة الهدر', 'money'),
      ro('status', 'الحالة'),
      ro('notes', 'ملاحظات'),
      ro('created_at', 'تاريخ التسجيل', 'datetime'),
    ],
  },
  /* ------------------------------ accounting ------------------------- */
  {
    key: 'accounting-cost-centers',
    title: 'Cost centres (accounting tags)',
    title_ar: 'مراكز التكلفة (وسوم المحاسبة)',
    module: 'accounting',
    kind: 'master',
    table: 'acc_cost_centers',
    permission_view: 'acc.cost_center.view',
    permission_import: 'acc.cost_center.manage',
    import: true,
    upsert: true,
    requires_tables: ['acc_cost_centers'],
    natural_key: ['code'],
    branch_column: 'branch_id',
    order_by: 'code',
    columns: [
      c('code', 'text', 'رمز مركز التكلفة', 'CC-KITCHEN', {
        required: true,
        max: 40,
      }),
      c('name_ar', 'text', 'الاسم بالعربية', 'المطبخ', {
        required: true,
        max: 200,
      }),
      c('name_en', 'text', 'الاسم بالإنجليزية', 'Kitchen', { max: 200 }),
      branchRef(),
      refCol(
        'parent_code',
        'parent_id',
        'acc_cost_centers',
        'code',
        'رمز المركز الأب (موجود مسبقاً)',
        'CC-OPS',
        { max: 40 },
      ),
      c('status', 'enum', 'الحالة', 'active', {
        values: STATUS_ACTIVE,
        desc: 'الحالة (active | inactive)',
      }),
    ],
    derive: levelFromParent('parent_id', 'level_no', 8),
  },
  {
    key: 'fixed-assets',
    title: 'Fixed assets register',
    title_ar: 'سجل الأصول الثابتة',
    module: 'accounting',
    kind: 'transaction',
    table: 'acc_fixed_assets',
    permission_view: 'acc.fixed_asset.view',
    import: false,
    upsert: false,
    requires_tables: ['acc_fixed_assets'],
    import_blocked_reason: {
      en: 'An asset posts its acquisition entry and builds a depreciation schedule; add it on the fixed-assets screen.',
      ar: 'الأصل يرحّل قيد الشراء ويبني جدول الإهلاك؛ يُضاف من شاشة الأصول الثابتة.',
    },
    natural_key: ['asset_number'],
    order_by: 'asset_number',
    date_column: 'acquisition_date',
    branch_column: 'branch_id',
    columns: [
      c('asset_number', 'text', 'رقم الأصل', 'FA-000001', { max: 20 }),
      c('name', 'text', 'الاسم', 'Oven', { max: 200 }),
      branchRef(),
      ro('acquisition_date', 'تاريخ الشراء', 'date'),
      ro('in_service_date', 'تاريخ التشغيل', 'date'),
      ro('acquisition_cost', 'تكلفة الشراء', 'money'),
      ro('salvage_value', 'القيمة التخريدية', 'money'),
      ro('useful_life_months', 'العمر بالأشهر', 'integer'),
      ro('depreciation_method', 'طريقة الإهلاك'),
      ro('accumulated_depreciation', 'مجمع الإهلاك', 'money'),
      ro('status', 'الحالة'),
    ],
  },
  {
    key: 'tax-groups',
    title: 'Tax groups',
    title_ar: 'مجموعات الضريبة',
    module: 'tax',
    kind: 'master',
    table: 'tax_groups',
    permission_view: 'tax.config.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'Tax groups are linked to rates, branches and the e-invoice mapping; change them on the tax configuration screen (audited).',
      ar: 'مجموعات الضريبة مرتبطة بالنسب والفروع وربط الفاتورة الإلكترونية؛ تُعدَّل من شاشة إعداد الضريبة (مع التدقيق).',
    },
    natural_key: ['code'],
    order_by: 'code',
    columns: [
      c('code', 'text', 'الرمز', 'GS16', { max: 40 }),
      c('name', 'text', 'الاسم', 'General sales 16%'),
      ro('description', 'الوصف'),
      ro('tax_treatment', 'المعالجة الضريبية'),
      ro('is_active', 'فعّال'),
    ],
  },
  {
    key: 'bank-accounts',
    title: 'Bank accounts',
    title_ar: 'الحسابات البنكية',
    module: 'banking',
    kind: 'master',
    table: 'bnk_bank_accounts',
    permission_view: 'bnk.bank_account.view',
    import: false,
    upsert: false,
    sensitive: true,
    import_blocked_reason: {
      en: 'A bank account is tied to its ledger, fee and interest accounts; create it on the banking screen.',
      ar: 'الحساب البنكي مربوط بحساباته المحاسبية (الدفتر والرسوم والفوائد)؛ يُنشأ من شاشة البنوك.',
    },
    natural_key: ['account_number'],
    order_by: 'bank_name',
    branch_column: 'branch_id',
    columns: [
      branchRef(),
      c('bank_name', 'text', 'البنك', 'Arab Bank'),
      c('account_name', 'text', 'اسم الحساب', 'Main account'),
      c('account_number', 'text', 'رقم الحساب', '0123456789'),
      ro('iban', 'الآيبان'),
      ro('swift_bic', 'SWIFT'),
      ro('currency_code', 'العملة'),
      ro('is_active', 'فعّال'),
    ],
  },
  /* ------------------------------ sales / kitchen / pos / delivery --- */
  {
    key: 'sales-customers',
    title: 'Customers (B2B / accounts receivable)',
    title_ar: 'عملاء المبيعات الآجلة (B2B)',
    module: 'sales',
    kind: 'master',
    table: 'sal_customers',
    permission_view: 'sal.customer.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'B2B customers carry credit limits, contacts and tax exemptions with approvals; create them on the sales customers screen.',
      ar: 'عملاء B2B لهم حدود ائتمان وجهات اتصال وإعفاءات ضريبية بموافقات؛ تُنشأ من شاشة عملاء المبيعات.',
    },
    natural_key: ['customer_no'],
    order_by: 'customer_no',
    columns: [
      c('customer_no', 'text', 'رقم العميل', 'C-000001', { max: 30 }),
      c('legal_name_ar', 'text', 'الاسم القانوني بالعربية', 'شركة الأمل'),
      ro('legal_name_en', 'الاسم القانوني بالإنجليزية'),
      ro('customer_type', 'النوع'),
      ro('tax_registration_no', 'الرقم الضريبي'),
      ro('payment_terms_days', 'مدة السداد بالأيام', 'integer'),
      ro('credit_limit', 'حد الائتمان', 'money'),
      ro('status', 'الحالة'),
    ],
  },
  {
    key: 'kitchen-stations',
    title: 'Kitchen stations',
    title_ar: 'محطات المطبخ',
    module: 'kds',
    kind: 'master',
    table: 'kds_stations',
    permission_view: 'kds.station.configure',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'Stations are routed to menu items and printers; configure them on the KDS screen.',
      ar: 'المحطات مربوطة بالأصناف والطابعات؛ تُضبط من شاشة المطبخ (KDS).',
    },
    natural_key: ['branch_code', 'code'],
    order_by: 'code',
    branch_column: 'branch_id',
    columns: [
      branchRef(),
      c('code', 'text', 'رمز المحطة', 'GRILL', { max: 30 }),
      c('name', 'text', 'الاسم', 'Grill'),
      ro('is_active', 'فعّالة'),
    ],
  },
  {
    key: 'pos-terminals',
    title: 'POS terminals',
    title_ar: 'أجهزة نقاط البيع',
    module: 'pos',
    kind: 'master',
    table: 'pos_terminals',
    permission_view: 'pos.terminal.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'A terminal is registered with a device token that is shown once; register it on the terminals screen.',
      ar: 'الجهاز يُسجَّل برمز جهاز يظهر مرة واحدة؛ يُسجَّل من شاشة الأجهزة.',
    },
    natural_key: ['terminal_code'],
    order_by: 'terminal_code',
    columns: [
      c('terminal_code', 'text', 'رمز الجهاز', 'POS-01', { max: 30 }),
      c('name', 'text', 'الاسم', 'Front counter'),
      ro('status', 'الحالة'),
      ro('last_seen_at', 'آخر ظهور', 'datetime'),
    ],
  },
  {
    key: 'delivery-zones',
    title: 'Delivery zones',
    title_ar: 'مناطق التوصيل',
    module: 'delivery',
    kind: 'master',
    table: 'dlv_zones',
    permission_view: 'delivery.zone.view',
    import: false,
    upsert: false,
    import_blocked_reason: {
      en: 'A zone has a map boundary, fee tiers and priority; draw it on the zones screen.',
      ar: 'المنطقة لها حدود على الخريطة وشرائح رسوم وأولوية؛ تُرسم من شاشة المناطق.',
    },
    natural_key: ['branch_code', 'name'],
    order_by: 'name',
    branch_column: 'branch_id',
    columns: [
      branchRef(),
      c('name', 'text', 'الاسم', 'Abdoun'),
      ro('zone_type', 'نوع المنطقة'),
      ro('fee_mode', 'نمط الرسوم'),
      ro('base_fee', 'الرسم الأساسي', 'money'),
      ro('min_order_amount', 'الحد الأدنى للطلب', 'money'),
      ro('eta_minutes', 'الزمن المتوقع (دقيقة)', 'integer'),
      ro('is_active', 'فعّالة'),
    ],
  },
  {
    key: 'delivery-drivers',
    title: 'Delivery drivers',
    title_ar: 'سائقو التوصيل',
    module: 'delivery',
    kind: 'master',
    table: 'dlv_drivers',
    permission_view: 'delivery.driver.view',
    import: false,
    upsert: false,
    sensitive: true,
    import_blocked_reason: {
      en: 'Drivers are linked to an employee, branches, a cash float and shifts; create them on the drivers screen.',
      ar: 'السائق مرتبط بموظف وفروع وعهدة نقدية ورديات؛ يُنشأ من شاشة السائقين.',
    },
    natural_key: ['phone'],
    order_by: 'name',
    columns: [
      c('name', 'text', 'الاسم', 'Omar'),
      c('phone', 'text', 'الهاتف', '0791234567', { max: 30 }),
      ro('vehicle_type', 'المركبة'),
      ro('vehicle_plate', 'اللوحة'),
      ro('license_expiry', 'انتهاء الرخصة', 'date'),
      ro('availability_status', 'التوفر'),
      ro('is_active', 'فعّال'),
    ],
  },
];

/*
 * Changes applied to existing R1 entities: they become full export + import
 * entities (the importer is in importers.n3.ts) and their export gets the
 * columns an import file needs.
 */
export const N3_OVERRIDES: Record<string, Partial<DataEntityDef>> = {
  'uom-units': {
    service_import: true,
    columns: [
      refCol(
        'category_code',
        'category_id',
        'uom_categories',
        'code',
        'رمز الفئة',
        'WEIGHT',
        { max: 30 },
      ),
      c('code', 'text', 'رمز الوحدة', 'KG', { max: 30 }),
      c('name', 'text', 'الاسم', 'Kilogram', { max: 100 }),
      ro('symbol', 'الرمز المختصر'),
      ro('factor_to_category_base', 'المعامل إلى الوحدة الأساسية', 'number'),
      ro('decimal_places', 'الخانات العشرية', 'integer'),
      ro('allow_fractional', 'يقبل الكسور'),
      ro('is_system_defined', 'وحدة نظام'),
      ro('is_active', 'فعّال'),
    ],
  },
  warehouses: {
    service_import: true,
    columns: [
      branchRef(),
      c('code', 'text', 'الرمز', 'WH-01', { max: 30 }),
      c('name', 'text', 'الاسم', 'Main store'),
      ro('warehouse_type', 'النوع'),
      ro('costing_method', 'طريقة التكلفة'),
      ro('status', 'الحالة'),
      ro('is_active', 'فعّال'),
    ],
  },
  branches: {
    service_import: true,
    columns: [
      c('code', 'text', 'الرمز', 'BR-01', { max: 30 }),
      c('name', 'text', 'الاسم', 'Main branch'),
      refCol(
        'parent_branch_code',
        'parent_branch_id',
        'branches',
        'code',
        'رمز الفرع الأعلى',
        'BR-00',
        { max: 30, readonly: true },
      ),
      ro('contract_type', 'نوع العقد'),
      ro('currency_code', 'العملة'),
      ro('timezone_code', 'المنطقة الزمنية'),
      ro('country_code', 'الدولة'),
      ro('status', 'الحالة'),
      ro('is_head_office', 'المقر الرئيسي'),
    ],
  },
  'chart-of-accounts': {
    service_import: true,
    columns: [
      refCol(
        'book_branch_code',
        'book_branch_id',
        'branches',
        'code',
        'رمز الفرع صاحب الدفتر',
        'BR-01',
        { max: 30 },
      ),
      c('code', 'text', 'رمز الحساب', '1101', { max: 20 }),
      c('name', 'text', 'اسم الحساب', 'Cash', { max: 200 }),
      refCol(
        'parent_code',
        'parent_account_id',
        'acc_accounts',
        'code',
        'رمز الحساب الأب',
        '11',
        { max: 20, readonly: true },
      ),
      ro('account_type', 'النوع'),
      ro('normal_balance', 'طبيعة الرصيد'),
      ro('level', 'المستوى', 'integer'),
      ro('statement', 'القائمة'),
      ro('is_postable', 'يقبل الترحيل'),
      ro('is_active', 'فعّال'),
    ],
  },
  recipes: {
    service_import: true,
  },
};

/* service exporters (R1 / wave 1) that are transactions: why they are export-only */
export const N3_SERVICE_IMPORT_BLOCKED: Record<
  string,
  { en: string; ar: string }
> = {
  'sales-invoices': {
    en: 'An invoice posts revenue, tax and stock; issue it from the sales invoice screen. Opening balances: use the opening-balance voucher.',
    ar: 'الفاتورة ترحّل الإيراد والضريبة والمخزون؛ تُصدر من شاشة فواتير المبيعات. للأرصدة الافتتاحية استخدم سند الرصيد الافتتاحي.',
  },
  'supplier-invoices': {
    en: 'A purchase invoice is matched to orders and receipts and posts payables and tax; enter it on the purchase invoice screen.',
    ar: 'فاتورة الشراء تُطابَق مع الأوامر والاستلامات وترحّل الذمم والضريبة؛ تُدخل من شاشة فواتير الشراء.',
  },
  'purchase-orders': {
    en: 'Purchase orders follow request / approval / receipt rules; create them in purchasing.',
    ar: 'أوامر الشراء تتبع قواعد الطلب والاعتماد والاستلام؛ تُنشأ من المشتريات.',
  },
  'pos-invoices': {
    en: 'POS invoices come only from the till (stock, cash drawer, tax, e-invoice).',
    ar: 'فواتير نقاط البيع تصدر من الكاشير فقط (مخزون، درج نقد، ضريبة، فاتورة إلكترونية).',
  },
  'pos-refunds': {
    en: 'Refunds reverse stock, cash and journal entries; run them from the POS return screen.',
    ar: 'المرتجعات تعكس المخزون والنقد والقيود؛ تُنفّذ من شاشة المرتجع في نقاط البيع.',
  },
  'journal-entries': {
    en: 'Journal entries are posted through the journal screen with period and approval checks.',
    ar: 'القيود اليومية تُرحَّل من شاشة القيود مع فحص الفترة والاعتماد.',
  },
  'supplier-payments': {
    en: 'Payments move cash / bank and settle invoices; use the payment voucher screen.',
    ar: 'الدفعات تحرك النقد والبنك وتسدد الفواتير؛ استخدم شاشة سندات الدفع.',
  },
  'payroll-runs': {
    en: 'Payroll is calculated by the payroll engine from attendance and contracts.',
    ar: 'الرواتب يحتسبها محرك الرواتب من الحضور والعقود.',
  },
  'stock-balances': {
    en: 'Balances are the result of stock movements; load opening stock with a stock count or an opening voucher.',
    ar: 'الأرصدة ناتج حركات المخزون؛ يُحمَّل المخزون الافتتاحي بجرد أو بسند افتتاحي.',
  },
};
