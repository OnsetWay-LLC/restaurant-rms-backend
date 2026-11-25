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
 * N8_MISC (2026-11-09). Reserved seed 091. Idempotent.
 *  1. permissions + role grants (a role missing from the database is skipped);
 *  2. the eight GEO country packs - DRAFT with legal review PENDING (BR-GEO-04):
 *     nothing here is legal advice, every value must be confirmed by the
 *     local accountant / lawyer and published through the review gate;
 *  3. the global payment provider catalog - adapter "planned", disabled and
 *     the country lists are NOT verified (countries_verified = false).
 * Existing packs / providers are never overwritten (ON CONFLICT DO NOTHING),
 * so a pack edited by a user survives a re-run.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'bnk.transfer.view',
    'View Bank Transfers',
    'View transfers between bank and treasury accounts.',
    'BNK',
  ],
  [
    'bnk.transfer.create',
    'Create Bank Transfers',
    'Create a transfer draft between bank / treasury accounts and request its void.',
    'BNK',
  ],
  [
    'bnk.transfer.approve',
    'Approve Bank Transfers',
    'Approve (post) a transfer and approve a void request of another user.',
    'BNK',
  ],
  [
    'chq.check.deposit',
    'Mark Cheque Presented',
    'Record that an issued cheque was presented to the bank.',
    'CHQ',
  ],
  [
    'chq.check.bounce',
    'Bounce Issued Cheque',
    'Record the return (bounce) of an issued cheque.',
    'CHQ',
  ],
  [
    'chq.check.replace',
    'Replace Issued Cheque',
    'Issue a replacement for a bounced or cancelled cheque.',
    'CHQ',
  ],
  [
    'chq.alert.view',
    'View Cheque Alerts',
    'View the log of cheque due-date alerts.',
    'CHQ',
  ],
  [
    'chq.alert-config.view',
    'View Cheque Alert Settings',
    'View the cheque due-date alert settings.',
    'CHQ',
  ],
  [
    'chq.alert-config.configure',
    'Configure Cheque Alerts',
    'Change the cheque due-date alert settings and run the alert job.',
    'CHQ',
  ],
  [
    'geo.pack.view',
    'View Country Packs',
    'View country packs, their versions and the readiness matrix.',
    'GEO',
  ],
  [
    'geo.pack.manage',
    'Manage Country Packs',
    'Create and edit country packs (drafts).',
    'GEO',
  ],
  [
    'geo.pack.publish',
    'Publish Country Packs',
    'Record the legal review and publish or unpublish a country pack.',
    'GEO',
  ],
  [
    'geo.payment_provider.view',
    'View Payment Providers',
    'View the global payment provider registry.',
    'GEO',
  ],
  [
    'geo.payment_provider.manage',
    'Manage Payment Providers',
    'Add providers and switch them on or off.',
    'GEO',
  ],
  [
    'rcp.allergen.view',
    'View Allergens and Nutrition',
    'View the allergen matrix and nutrition of recipes.',
    'RCP',
  ],
  [
    'rcp.allergen.manage',
    'Manage Allergens and Nutrition',
    'Review recipe allergens, set nutrition and write allergens to the menu item.',
    'RCP',
  ],
  [
    'rcp.recipe.export',
    'Export Recipes',
    'Export recipes to CSV or JSON.',
    'RCP',
  ],
  [
    'rcp.recipe.import',
    'Import Recipes',
    'Import new recipes from CSV or JSON.',
    'RCP',
  ],
  [
    'qlt.recipe_compliance.schedule',
    'Schedule Compliance Checks',
    'Set the weekly recipe compliance target per branch.',
    'QLT',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);
const VIEWS = ALL.filter((code) => code.endsWith('.view'));
const BANK_OPS = [
  'bnk.transfer.view',
  'bnk.transfer.create',
  'chq.check.deposit',
  'chq.check.bounce',
  'chq.check.replace',
  'chq.alert.view',
  'chq.alert-config.view',
];
const RECIPE_OPS = [
  'rcp.allergen.view',
  'rcp.allergen.manage',
  'rcp.recipe.export',
  'rcp.recipe.import',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  ACCOUNTANT: BANK_OPS,
  HQ_ACCOUNTANT: BANK_OPS,
  AUDITOR: VIEWS,
  KITCHEN_MANAGER: [...RECIPE_OPS, 'qlt.recipe_compliance.schedule'],
  CHEF: ['rcp.allergen.view', 'rcp.allergen.manage', 'rcp.recipe.export'],
  KITCHEN: ['rcp.allergen.view'],
  BRANCH_MANAGER: [
    'rcp.allergen.view',
    'qlt.recipe_compliance.schedule',
    'geo.pack.view',
  ],
  WAITER: ['rcp.allergen.view'],
  CASHIER: ['rcp.allergen.view'],
};

type Labels = Record<string, { ar: string; en: string }>;

function labels(
  taxName: { ar: string; en: string },
  taxId: { ar: string; en: string },
): Labels {
  return {
    invoice: { ar: 'فاتورة ضريبية', en: 'Tax Invoice' },
    simplified_invoice: {
      ar: 'فاتورة ضريبية مبسطة',
      en: 'Simplified Tax Invoice',
    },
    credit_note: { ar: 'إشعار دائن', en: 'Credit Note' },
    receipt: { ar: 'إيصال', en: 'Receipt' },
    tax_total: taxName,
    tax_id: taxId,
  };
}

interface PackSeed {
  code: string;
  ar: string;
  en: string;
  currency: string;
  decimals: number;
  symbolAr: string;
  symbolEn: string;
  locale: string;
  tz: string;
  dial: string;
  phoneRegex: string;
  phoneExample: string;
  vat: number;
  taxIdRegex: string | null;
  eInvoicing: string | null;
  weekStart: number;
  weekend: number[];
  methods: [string, string, string, string][];
}

const CORE_METHODS: [string, string, string, string][] = [
  ['cash', 'نقدًا', 'Cash', 'cash'],
  ['card', 'بطاقة', 'Card', 'card'],
  ['bank_transfer', 'حوالة بنكية', 'Bank transfer', 'bank_transfer'],
  ['cheque', 'شيك', 'Cheque', 'cheque'],
];

const PACKS: PackSeed[] = [
  {
    code: 'JO',
    ar: 'الأردن',
    en: 'Jordan',
    currency: 'JOD',
    decimals: 3,
    symbolAr: 'د.أ',
    symbolEn: 'JOD',
    locale: 'ar-JO',
    tz: 'Asia/Amman',
    dial: '+962',
    phoneRegex: '^7[789]\\d{7}$',
    phoneExample: '791234567',
    vat: 16,
    taxIdRegex: null,
    eInvoicing: 'JoFotara',
    weekStart: 0,
    weekend: [5, 6],
    methods: [...CORE_METHODS, ['cliq', 'كليك', 'CliQ', 'instant_transfer']],
  },
  {
    code: 'SA',
    ar: 'السعودية',
    en: 'Saudi Arabia',
    currency: 'SAR',
    decimals: 2,
    symbolAr: 'ر.س',
    symbolEn: 'SAR',
    locale: 'ar-SA',
    tz: 'Asia/Riyadh',
    dial: '+966',
    phoneRegex: '^5\\d{8}$',
    phoneExample: '512345678',
    vat: 15,
    taxIdRegex: '^3\\d{13}3$',
    eInvoicing: 'ZATCA',
    weekStart: 0,
    weekend: [5, 6],
    methods: [
      ...CORE_METHODS,
      ['mada', 'مدى', 'mada', 'scheme'],
      ['stc_pay', 'STC Pay', 'STC Pay', 'wallet'],
    ],
  },
  {
    code: 'EG',
    ar: 'مصر',
    en: 'Egypt',
    currency: 'EGP',
    decimals: 2,
    symbolAr: 'ج.م',
    symbolEn: 'EGP',
    locale: 'ar-EG',
    tz: 'Africa/Cairo',
    dial: '+20',
    phoneRegex: '^1[0125]\\d{8}$',
    phoneExample: '1012345678',
    vat: 14,
    taxIdRegex: '^\\d{9}$',
    eInvoicing: 'ETA',
    weekStart: 6,
    weekend: [5, 6],
    methods: [
      ...CORE_METHODS,
      ['instapay', 'إنستاباي', 'InstaPay', 'instant_transfer'],
      ['meeza', 'ميزة', 'Meeza', 'scheme'],
      ['wallet', 'محفظة إلكترونية', 'Mobile wallet', 'wallet'],
    ],
  },
  {
    code: 'AE',
    ar: 'الإمارات',
    en: 'United Arab Emirates',
    currency: 'AED',
    decimals: 2,
    symbolAr: 'د.إ',
    symbolEn: 'AED',
    locale: 'ar-AE',
    tz: 'Asia/Dubai',
    dial: '+971',
    phoneRegex: '^5\\d{8}$',
    phoneExample: '501234567',
    vat: 5,
    taxIdRegex: '^\\d{15}$',
    eInvoicing: null,
    weekStart: 1,
    weekend: [6, 0],
    methods: [...CORE_METHODS],
  },
  {
    code: 'KW',
    ar: 'الكويت',
    en: 'Kuwait',
    currency: 'KWD',
    decimals: 3,
    symbolAr: 'د.ك',
    symbolEn: 'KWD',
    locale: 'ar-KW',
    tz: 'Asia/Kuwait',
    dial: '+965',
    phoneRegex: '^[569]\\d{7}$',
    phoneExample: '51234567',
    vat: 0,
    taxIdRegex: null,
    eInvoicing: null,
    weekStart: 0,
    weekend: [5, 6],
    methods: [...CORE_METHODS, ['knet', 'كي نت', 'KNET', 'scheme']],
  },
  {
    code: 'BH',
    ar: 'البحرين',
    en: 'Bahrain',
    currency: 'BHD',
    decimals: 3,
    symbolAr: 'د.ب',
    symbolEn: 'BHD',
    locale: 'ar-BH',
    tz: 'Asia/Bahrain',
    dial: '+973',
    phoneRegex: '^[36]\\d{7}$',
    phoneExample: '36001234',
    vat: 10,
    taxIdRegex: null,
    eInvoicing: null,
    weekStart: 0,
    weekend: [5, 6],
    methods: [...CORE_METHODS, ['benefit', 'بنفت', 'BENEFIT', 'scheme']],
  },
  {
    code: 'QA',
    ar: 'قطر',
    en: 'Qatar',
    currency: 'QAR',
    decimals: 2,
    symbolAr: 'ر.ق',
    symbolEn: 'QAR',
    locale: 'ar-QA',
    tz: 'Asia/Qatar',
    dial: '+974',
    phoneRegex: '^[3567]\\d{7}$',
    phoneExample: '33123456',
    vat: 0,
    taxIdRegex: null,
    eInvoicing: null,
    weekStart: 0,
    weekend: [5, 6],
    methods: [...CORE_METHODS, ['napas', 'نابس', 'NAPS', 'scheme']],
  },
  {
    code: 'OM',
    ar: 'عُمان',
    en: 'Oman',
    currency: 'OMR',
    decimals: 3,
    symbolAr: 'ر.ع',
    symbolEn: 'OMR',
    locale: 'ar-OM',
    tz: 'Asia/Muscat',
    dial: '+968',
    phoneRegex: '^[79]\\d{7}$',
    phoneExample: '92123456',
    vat: 5,
    taxIdRegex: null,
    eInvoicing: null,
    weekStart: 0,
    weekend: [5, 6],
    methods: [...CORE_METHODS, ['omannet', 'عمان نت', 'OmanNet', 'scheme']],
  },
];

/* [code, name_ar, name_en, kind, countries, currencies] - planned adapters; countries NOT verified */
const PROVIDERS: [string, string, string, string, string[], string[]][] = [
  ['mock_gateway', 'بوابة تجريبية', 'Mock gateway (tests)', 'card', [], []],
  [
    'hyperpay',
    'هايبرباي',
    'HyperPay',
    'card',
    ['SA', 'AE', 'JO', 'EG', 'KW', 'BH', 'QA', 'OM'],
    [],
  ],
  ['moyasar', 'مُيسّر', 'Moyasar', 'card', ['SA'], ['SAR']],
  [
    'tap',
    'تاب للمدفوعات',
    'Tap Payments',
    'card',
    ['KW', 'SA', 'AE', 'BH', 'QA', 'OM', 'JO', 'EG'],
    [],
  ],
  [
    'paytabs',
    'باي تابس',
    'PayTabs',
    'card',
    ['SA', 'AE', 'JO', 'EG', 'KW', 'BH', 'QA', 'OM'],
    [],
  ],
  [
    'myfatoorah',
    'ماي فاتورة',
    'MyFatoorah',
    'card',
    ['KW', 'SA', 'AE', 'BH', 'QA', 'OM', 'JO', 'EG'],
    [],
  ],
  ['checkout', 'تشيك آوت', 'Checkout.com', 'card', [], []],
  ['stripe', 'سترايب', 'Stripe', 'card', ['AE'], []],
  [
    'network_international',
    'نتورك إنترناشونال',
    'Network International',
    'card',
    ['AE'],
    ['AED'],
  ],
  ['paymob', 'باي موب', 'Paymob', 'card', ['EG'], ['EGP']],
  ['fawry', 'فوري', 'Fawry', 'wallet', ['EG'], ['EGP']],
  ['cliq', 'كليك', 'CliQ', 'instant_transfer', ['JO'], ['JOD']],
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

      if (!role) continue;

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `N8_MISC permissions for ${roleCode} were not all found`,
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

    for (const pack of PACKS) {
      await trx('geo_country_packs')
        .withSchema(APP_SCHEMA)
        .insert({
          country_code: pack.code,
          name_ar: pack.ar,
          name_en: pack.en,
          status: 'draft',
          currency_code: pack.currency,
          currency_decimals: pack.decimals,
          currency_symbol_ar: pack.symbolAr,
          currency_symbol_en: pack.symbolEn,
          default_locale: pack.locale,
          languages: JSON.stringify(['ar', 'en']),
          timezone: pack.tz,
          phone_dial_code: pack.dial,
          phone_national_regex: pack.phoneRegex,
          phone_example: pack.phoneExample,
          vat_enabled: pack.vat > 0,
          vat_standard_rate: pack.vat.toFixed(3),
          tax_id_regex: pack.taxIdRegex,
          week_start: pack.weekStart,
          weekend_days: JSON.stringify(pack.weekend),
          rtl: true,
          e_invoicing_system: pack.eInvoicing,
          document_labels: JSON.stringify(
            labels(
              { ar: 'ضريبة القيمة المضافة', en: 'VAT' },
              { ar: 'الرقم الضريبي', en: 'Tax ID' },
            ),
          ),
          payment_methods: JSON.stringify(
            pack.methods.map(([methodCode, nameAr, nameEn, kind]) => ({
              code: methodCode,
              name_ar: nameAr,
              name_en: nameEn,
              kind,
            })),
          ),
          legal_review_status: 'pending',
        })
        .onConflict('country_code')
        .ignore();
    }

    let order = 10;

    for (const [
      providerCode,
      nameAr,
      nameEn,
      kind,
      countries,
      currencies,
    ] of PROVIDERS) {
      await trx('geo_payment_providers')
        .withSchema(APP_SCHEMA)
        .insert({
          provider_code: providerCode,
          name_ar: nameAr,
          name_en: nameEn,
          kind,
          countries: JSON.stringify(countries),
          countries_verified: false,
          currencies: JSON.stringify(currencies),
          capabilities: JSON.stringify({}),
          adapter_status: providerCode === 'mock_gateway' ? 'built' : 'planned',
          is_enabled: false,
          sort_order: order,
        })
        .onConflict('provider_code')
        .ignore();
      order += 10;
    }
  });
}
