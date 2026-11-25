import type {
  BoxDef,
  BoxSection,
  CellSpec,
  CheckDef,
  DataSourceCode,
  SourceParams,
  TaxKind,
  TemplateDef,
  Verification,
} from './tax-engine.types';

/*
 * T2_TAX_RETURN: the templates the system ships with. They are DATA:
 * the migration inserts them (is_system = true), the owner can clone
 * and edit the copies, and the engine never reads this file at run
 * time (it reads the database).
 *
 * Sources of the Jordanian templates (also listed in NOTES.md):
 *  - ISTD, general sales tax return, form CED:PR15.F12 (updated 2022/11/7):
 *    istd.gov.jo/ebv4.0/root_storage/ar/eb_list_page/اقرار_بالضريبة_العامة_على_المبيعات-3.pdf
 *  - ISTD, special sales tax declaration, form CED:PR15.F22:
 *    istd.gov.jo/ebv4.0/root_storage/en/eb_list_page/sst_declaration-0.pdf
 *  - General Sales Tax Law No. 6 of 1994 as amended (Law 29 of 2009):
 *    istd.gov.jo/ebv4.0/root_storage/en/eb_list_page/gst_law.pdf
 *  - ISTD instructions on paying / instalments / deferral of sales tax (Art. 8):
 *    istd.gov.jo/EBV4.0/Root_Storage/AR/Information_Center/تعليمات_طرق_دفع_ضريبة_المبيعات_وتوريدها_وتقسيطها_وتأجيل_دفعها.pdf
 *
 * `verification` says how sure the numbering of a box is:
 *   official_text : wording / formula read from the authority's form
 *   sample_return : numbering of the team lead's sample returns; the text
 *                   extraction of the official PDF could not confirm it
 */

const data = (
  source: DataSourceCode,
  params?: SourceParams,
  extra?: Partial<CellSpec>,
): CellSpec => ({
  kind: 'data',
  source,
  ...(params ? { params } : {}),
  ...extra,
});

const formula = (expr: string): CellSpec => ({ kind: 'formula', expr });
const questionNo = (): CellSpec => ({ kind: 'manual', default: '0' });

interface BoxInput {
  key: string;
  section: BoxSection;
  ar: string;
  en: string;
  value?: CellSpec;
  tax?: CellSpec;
  memo?: boolean;
  official_no?: string;
  official_ref?: string;
  verification?: Verification;
  manual_group?: string;
  help_ar?: string;
  help_en?: string;
}

function boxes(list: BoxInput[]): BoxDef[] {
  return list.map((b, index) => ({
    key: b.key,
    section: b.section,
    sort_order: (index + 1) * 10,
    label_ar: b.ar,
    label_en: b.en,
    memo: b.memo ?? false,
    official_no: b.official_no ?? null,
    official_ref: b.official_ref ?? null,
    verification: b.verification ?? 'sample_return',
    value: b.value ?? null,
    tax: b.tax ?? null,
    manual_group: b.manual_group ?? null,
    help_ar: b.help_ar ?? null,
    help_en: b.help_en ?? null,
  }));
}

const JO_DUE = { type: 'end_of_month_after' as const, months: 1 };
const JO_PENALTY = {
  rate_per_week: '0.004',
  max_fraction: null,
  source:
    'ISTD instructions on payment of sales tax, Art. 8: a delay fine of 4 per thousand of the tax due for each week of delay or part of a week',
};

const REFUND_EXCEEDS: CheckDef = {
  code: 'REFUND_EXCEEDS_CREDIT',
  expr: 'T("18") < 0',
  message_ar:
    'مبالغ الاسترداد المطلوبة (16 + 17) أكبر من الرصيد الدائن في الخانة 15.',
  message_en: 'Refunds requested (16 + 17) exceed the credit in box 15.',
  blocking: true,
};

/* apportionment of the input tax to exempt supplies: input tax × exempt sales / supplies that give a right to deduct or are exempt */
const GST_NON_DEDUCTIBLE =
  'IF(SUMV("6","7","8","10") == 0, 0, ROUND(SUMT("2","3") * V("10") / SUMV("6","7","8","10"), 4))';

/* ------------------------------ JO_GST ------------------------------ */

export const JO_GST_TEMPLATE: TemplateDef = {
  id: null,
  code: 'JO_GST',
  version: 1,
  status: 'active',
  regime_code: 'JO_GST',
  country_code: 'JO',
  tax_kind: 'sales_tax',
  name_ar: 'إقرار الضريبة العامة على المبيعات (الأردن)',
  name_en: 'General sales tax return (Jordan)',
  official_form_code: 'CED:PR15.F12',
  period_months: 2,
  due_date_rule: JO_DUE,
  penalty_rule: JO_PENALTY,
  net_payable_expr: 'T("14") - T("15")',
  carry_box: '18',
  checks: [REFUND_EXCEEDS],
  sources: [
    'ISTD form CED:PR15.F12 (updated 2022/11/7) — istd.gov.jo اقرار_بالضريبة_العامة_على_المبيعات-3.pdf',
    'General Sales Tax Law 6/1994 as amended — Art. 6 (16%), Art. 7 (zero rate / exemption), Art. 16 (tax period), Art. 19 (deduction), Art. 20 (refund)',
    'ISTD payment instructions Art. 8 (payment within one month of the end of the period; 4 per thousand per week)',
  ],
  notes:
    'Boxes 1, 2, 3, 5, 6, 7, 14, 16, 17 and 18 and the formulas of 14 and 18 were read from the official form. The exact printed numbers of boxes 8 to 13 and 19 could not be confirmed from the PDF text; they follow the sample returns and the formula (6 + 11 + 13) − (1 + 2 + 3 + 12). Compare with the portal form and renumber in the template editor if they differ.',
  is_system: true,
  boxes: boxes([
    {
      key: '6.16',
      section: 'sales',
      ar: 'المبيعات المحلية الخاضعة للضريبة بنسبة 16%',
      en: 'Local sales taxable at 16%',
      value: data('sales.taxable', { rates: [16] }),
      tax: data('sales.taxable', { rates: [16] }),
      manual_group: 'sales_split',
      official_ref: 'box 6, 16% column',
      verification: 'official_text',
    },
    {
      key: '6.10',
      section: 'sales',
      ar: 'المبيعات المحلية الخاضعة للضريبة بنسبة 10%',
      en: 'Local sales taxable at 10%',
      value: data('sales.taxable', { rates: [10] }),
      tax: data('sales.taxable', { rates: [10] }),
      manual_group: 'sales_split',
      official_ref: 'box 6, 10% column',
      verification: 'official_text',
    },
    {
      key: '6.4',
      section: 'sales',
      ar: 'المبيعات المحلية الخاضعة للضريبة بنسبة 4%',
      en: 'Local sales taxable at 4%',
      value: data('sales.taxable', { rates: [4] }),
      tax: data('sales.taxable', { rates: [4] }),
      manual_group: 'sales_split',
      official_ref: 'box 6, 4% column',
      verification: 'official_text',
    },
    {
      key: '6.x',
      section: 'sales',
      ar: 'المبيعات المحلية الخاضعة للضريبة بنسب أخرى',
      en: 'Local sales taxable at other rates',
      value: data('sales.taxable', { rates: 'other' }),
      tax: data('sales.taxable', { rates: 'other' }),
      manual_group: 'sales_split',
      official_ref: 'box 6, other-rates column',
      verification: 'official_text',
    },
    {
      key: '6',
      section: 'sales',
      ar: 'مجموع المبيعات المحلية الخاضعة للضريبة',
      en: 'Total local taxable sales',
      value: formula('SUMV("6.16","6.10","6.4","6.x")'),
      tax: formula('SUMT("6.16","6.10","6.4","6.x")'),
      official_no: '6',
      verification: 'official_text',
    },
    {
      key: '7',
      section: 'sales',
      ar: 'المبيعات المحلية من السلع والخدمات الخاضعة لنسبة الصفر',
      en: 'Local sales to zero-rated entities / zero-rated goods and services',
      value: data('sales.zero_rated', undefined, {
        required_source:
          'Sales invoices of zero-rated or exempted-by-decision customers',
      }),
      official_no: '7',
      verification: 'official_text',
    },
    {
      key: '8',
      section: 'sales',
      ar: 'الصادرات (المبيعات المصدّرة)',
      en: 'Exports',
      value: data('sales.export', undefined, {
        required_source:
          'Export invoices (class the export tax group as export)',
      }),
      help_ar:
        'تُؤخذ من فواتير المبيعات لمجموعات الضريبة المصنّفة «تصدير»؛ وتُعرض تصاريح التصدير الجمركية كدليل.',
      help_en:
        'From the sales documents of the tax groups classed as export; export customs declarations are shown as evidence.',
    },
    {
      key: '9',
      section: 'sales',
      ar: 'المبيعات غير الخاضعة للضريبة',
      en: 'Non-taxable sales',
      value: data('sales.non_taxable', undefined, {
        required_source: 'Sales outside the scope of the tax',
      }),
    },
    {
      key: '10',
      section: 'sales',
      ar: 'المبيعات المحلية المعفاة',
      en: 'Local exempt sales',
      value: data('sales.exempt', undefined, {
        required_source: 'Sales invoices of exempt goods / services',
      }),
    },
    {
      key: '11',
      section: 'sales',
      ar: 'ضريبة غير قابلة للخصم (تخص مبيعات معفاة)',
      en: 'Non-deductible tax (relating to exempt sales)',
      tax: { kind: 'formula', expr: GST_NON_DEDUCTIBLE, allow_override: true },
      help_ar:
        'تُحتسب بالتناسب: ضريبة المدخلات (2 + 3) × المبيعات المعفاة ÷ (6 + 7 + 8 + 10). يؤكدها المحاسب أو يعدّلها.',
      help_en:
        'Apportioned: input tax (2 + 3) × exempt sales ÷ (6 + 7 + 8 + 10). The accountant confirms or types over it.',
    },
    {
      key: '1',
      section: 'purchases',
      ar: 'الرصيد المدور من الفترة السابقة',
      en: 'Balance carried from the previous period',
      tax: {
        kind: 'prior',
        prior_box: '18',
        prior_col: 'tax',
        prior_fallback: 'gl_opening_credit',
      },
      official_no: '1',
      verification: 'official_text',
    },
    ...[
      ['16', 16],
      ['10', 10],
      ['4', 4],
    ].map(([k, r]): BoxInput => ({
      key: `2.${String(k)}`,
      section: 'purchases',
      ar: `المشتريات المحلية الخاضعة للضريبة بنسبة ${String(k)}%`,
      en: `Local purchases taxable at ${String(k)}%`,
      value: data('purchases.taxable', { rates: [Number(r)] }),
      tax: data('purchases.taxable', { rates: [Number(r)] }),
      official_ref: `box 2, ${String(k)}% column`,
      verification: 'official_text',
    })),
    {
      key: '2.x',
      section: 'purchases',
      ar: 'المشتريات المحلية الخاضعة للضريبة بنسب أخرى',
      en: 'Local purchases taxable at other rates',
      value: data('purchases.taxable', { rates: 'other' }),
      tax: data('purchases.taxable', { rates: 'other' }),
      official_ref: 'box 2, other-rates column',
      verification: 'official_text',
    },
    {
      key: '2.0',
      section: 'purchases',
      ar: 'المشتريات المحلية بنسبة الصفر',
      en: 'Local purchases at the zero rate',
      value: data('purchases.zero_rated'),
    },
    {
      key: '2.A',
      section: 'purchases',
      ar: 'منها: الأصول (للعلم)',
      en: 'of which: assets (memo)',
      memo: true,
      value: data('purchases.taxable', { rates: 'all', target: 'asset' }),
      tax: data('purchases.taxable', { rates: 'all', target: 'asset' }),
    },
    {
      key: '2.E',
      section: 'purchases',
      ar: 'منها: المصاريف (للعلم)',
      en: 'of which: expenses (memo)',
      memo: true,
      value: data('purchases.taxable', { rates: 'all', target: 'expense' }),
      tax: data('purchases.taxable', { rates: 'all', target: 'expense' }),
    },
    {
      key: '2',
      section: 'purchases',
      ar: 'مجموع المشتريات المحلية الخاضعة للضريبة',
      en: 'Total local purchases',
      value: formula('SUMV("2.16","2.10","2.4","2.x")'),
      tax: formula('SUMT("2.16","2.10","2.4","2.x")'),
      official_no: '2',
      verification: 'official_text',
    },
    ...[
      ['16', 16],
      ['10', 10],
      ['4', 4],
    ].map(([k, r]): BoxInput => ({
      key: `3.${String(k)}`,
      section: 'purchases',
      ar: `المستوردات الخاضعة للضريبة بنسبة ${String(k)}%`,
      en: `Imports taxable at ${String(k)}%`,
      value: data('imports.taxable', { rates: [Number(r)] }),
      tax: data('imports.taxable', { rates: [Number(r)] }),
      official_ref: `box 3, ${String(k)}% column`,
      verification: 'official_text',
    })),
    {
      key: '3.x',
      section: 'purchases',
      ar: 'المستوردات الخاضعة للضريبة بنسب أخرى',
      en: 'Imports taxable at other rates',
      value: data('imports.taxable', { rates: 'other' }),
      tax: data('imports.taxable', { rates: 'other' }),
      official_ref: 'box 3, other-rates column',
      verification: 'official_text',
    },
    {
      key: '3.0',
      section: 'purchases',
      ar: 'المستوردات بنسبة الصفر',
      en: 'Imports at the zero rate',
      value: data('imports.zero_rated'),
      official_ref: 'box 3, zero column',
      verification: 'official_text',
    },
    {
      key: '3.S',
      section: 'purchases',
      ar: 'الخدمات المستوردة الخاضعة للضريبة',
      en: 'Imported services subject to the tax',
      value: data('imports.services', { rates: 'all' }),
      tax: data('imports.services', { rates: 'all' }),
    },
    {
      key: '3',
      section: 'purchases',
      ar: 'مجموع المستوردات الخاضعة للضريبة',
      en: 'Total imports',
      value: formula('SUMV("3.16","3.10","3.4","3.x","3.0","3.S")'),
      tax: formula('SUMT("3.16","3.10","3.4","3.x","3.S")'),
      official_no: '3',
      verification: 'official_text',
    },
    {
      key: '4',
      section: 'purchases',
      ar: 'المستوردات مؤجلة توريد الضريبة',
      en: 'Imports with the tax payment deferred',
      value: data('imports.deferred', undefined, {
        required_source: 'Customs decisions deferring the tax',
      }),
      official_no: '4',
    },
    {
      key: '5',
      section: 'purchases',
      ar: 'المشتريات والمستوردات المعفاة',
      en: 'Exempt purchases and imports',
      value: data('purchases.exempt_and_imports', undefined, {
        required_source: 'Exempt purchase invoices and customs declarations',
      }),
      official_no: '5',
      verification: 'official_text',
    },
    {
      key: '14',
      section: 'totals',
      ar: 'الضريبة المستحقة: (6 + 11 + 13) − (1 + 2 + 3 + 12) إذا كانت موجبة',
      en: 'Tax payable: (6 + 11 + 13) − (1 + 2 + 3 + 12), when positive',
      tax: formula('POS(SUMT("6","11","13") - SUMT("1","2","3","12"))'),
      official_ref:
        'formula printed on the form: ضريبة الخانات (6 + 11 + 13) - (1 + 2 + 3 + 12)',
      verification: 'official_text',
    },
    {
      key: '15',
      section: 'totals',
      ar: 'رصيد دائن لصالحكم: (6 + 11 + 13) − (1 + 2 + 3 + 12) إذا كانت سالبة',
      en: 'Credit in your favour: (6 + 11 + 13) − (1 + 2 + 3 + 12), when negative',
      tax: formula('NEG(SUMT("6","11","13") - SUMT("1","2","3","12"))'),
      verification: 'official_text',
    },
    {
      key: '16',
      section: 'totals',
      ar: 'هل ترغب باسترداد الضريبة العامة عن السلع والخدمات المصدرة إن وجدت؟ (نعم: المبلغ المطلوب، لا: صفر)',
      en: 'Refund of the tax on exported goods and services (only if requested)',
      tax: questionNo(),
      official_no: '16',
      official_ref:
        'هل ترغب باسترداد الضريبة العامة عن السلع والخدمات المصدرة ان وجدت؟',
      verification: 'official_text',
    },
    {
      key: '17',
      section: 'totals',
      ar: 'هل ترغب باسترداد الضريبة العامة التي مضى على دفعها أكثر من شهرين؟ (نعم: المبلغ، لا: صفر)',
      en: 'Refund of tax paid more than two months ago (only if requested)',
      tax: questionNo(),
      official_no: '17',
      official_ref:
        'هل ترغب باسترداد الضريبة العامة التي مضى على دفعها أكثر من شهرين؟',
      verification: 'official_text',
    },
    {
      key: '18',
      section: 'totals',
      ar: 'الرصيد المدور للفترة القادمة = 15 − (16 + 17)',
      en: 'Balance carried to the next period = 15 − (16 + 17)',
      tax: formula('T("15") - SUMT("16","17")'),
      official_no: '18',
      official_ref: 'formula printed on the form: 15 - (16 + 17)',
      verification: 'official_text',
    },
    {
      key: '12',
      section: 'adjustments',
      ar: 'حركة تعديل لصالح المسجل',
      en: 'Adjustment movement in favour of the registrant',
      tax: data('adjustments.registrant', undefined, { default: '0' }),
    },
    {
      key: '13',
      section: 'adjustments',
      ar: 'حركة تعديل لصالح الدائرة',
      en: 'Adjustment movement in favour of the department',
      tax: data('adjustments.department', undefined, { default: '0' }),
    },
    {
      key: '19',
      section: 'adjustments',
      ar: 'استرداد الضريبة عن المواد التي دخلت في إنتاج سلع (إن طُلب)',
      en: 'Refund of the tax on inputs of goods produced for export (only if requested)',
      tax: questionNo(),
      help_ar: 'يُملأ فقط عند طلب الاسترداد حسب معادلات التصنيع.',
      help_en:
        'Filled only when the refund is requested, per the manufacturing formulas.',
    },
  ]),
};

/* ------------------------------ JO_SPECIAL --------------------------- */

export const JO_SPECIAL_TEMPLATE: TemplateDef = {
  id: null,
  code: 'JO_SPECIAL',
  version: 1,
  status: 'active',
  regime_code: 'JO_SPECIAL',
  country_code: 'JO',
  tax_kind: 'special',
  name_ar: 'إقرار الضريبة الخاصة (الأردن)',
  name_en: 'Special sales tax declaration (Jordan)',
  official_form_code: 'CED:PR15.F22',
  period_months: 1,
  due_date_rule: JO_DUE,
  penalty_rule: JO_PENALTY,
  net_payable_expr: 'T("12") - T("13")',
  carry_box: '15',
  checks: [
    {
      code: 'REFUND_EXCEEDS_CREDIT',
      expr: 'T("15") < 0',
      message_ar: 'مبلغ الاسترداد (14) أكبر من الرصيد الدائن (13).',
      message_en: 'The refund (14) exceeds the credit (13).',
      blocking: true,
    },
  ],
  sources: [
    'ISTD form CED:PR15.F22, SST Declaration — istd.gov.jo sst_declaration-0.pdf (boxes 01 to 15 as printed)',
    'General Sales Tax Law 6/1994 as amended — Art. 2(a), 4(c), 6(b), Art. 16 (special-tax registrants file monthly)',
  ],
  notes:
    'Box numbers and labels are those printed on the official English declaration. The form prints "01" for the adjustment in favour of the registrant (box 10); the formulas use 10.',
  is_system: true,
  boxes: boxes([
    {
      key: '5',
      section: 'sales',
      ar: 'المبيعات المحلية الخاضعة للضريبة الخاصة',
      en: 'Local sales subject to the special tax',
      value: data('special.sales'),
      tax: data('special.sales'),
      official_no: '05',
      verification: 'official_text',
    },
    {
      key: '6',
      section: 'sales',
      ar: 'المبيعات المحلية لجهات وسلع وخدمات خاضعة لنسبة الصفر',
      en: 'Local sales to zero-rated entities / zero-rated goods and services',
      value: data('special.sales_zero_rated'),
      official_no: '06',
      verification: 'official_text',
    },
    {
      key: '7',
      section: 'sales',
      ar: 'الصادرات',
      en: 'Exports',
      value: data('special.exports'),
      official_no: '07',
      verification: 'official_text',
    },
    {
      key: '8',
      section: 'sales',
      ar: 'المبيعات المحلية المعفاة',
      en: 'Exempt local sales',
      value: data('special.sales_exempt'),
      official_no: '08',
      verification: 'official_text',
    },
    {
      key: '9',
      section: 'sales',
      ar: 'ضريبة غير قابلة للخصم (تخص مبيعات معفاة)',
      en: 'Non-deductible tax (relating to exempt sales)',
      tax: {
        kind: 'formula',
        expr: 'IF(SUMV("5","6","7","8") == 0, 0, ROUND(SUMT("2","3") * V("8") / SUMV("5","6","7","8"), 4))',
        allow_override: true,
      },
      official_no: '09',
      verification: 'official_text',
      help_en:
        'Apportioned: input special tax (2 + 3) × exempt sales ÷ (5 + 6 + 7 + 8). The accountant confirms or types over it.',
      help_ar:
        'تُحتسب بالتناسب: (2 + 3) × المبيعات المعفاة ÷ (5 + 6 + 7 + 8). يؤكدها المحاسب أو يعدّلها.',
    },
    {
      key: '1',
      section: 'purchases',
      ar: 'الرصيد المدور من الفترة السابقة',
      en: 'Credit carried forward from the previous period',
      tax: {
        kind: 'prior',
        prior_box: '15',
        prior_col: 'tax',
        prior_fallback: 'zero',
      },
      official_no: '01',
      verification: 'official_text',
    },
    {
      key: '2',
      section: 'purchases',
      ar: 'المشتريات المحلية الخاضعة للضريبة الخاصة',
      en: 'Local purchases subject to the special tax',
      value: data('special.purchases'),
      tax: data('special.purchases'),
      official_no: '02',
      verification: 'official_text',
    },
    {
      key: '3',
      section: 'purchases',
      ar: 'المستوردات الخاضعة للضريبة الخاصة',
      en: 'Imports subject to the special tax',
      value: data('special.imports'),
      tax: data('special.imports'),
      official_no: '03',
      verification: 'official_text',
    },
    {
      key: '4',
      section: 'purchases',
      ar: 'المشتريات والمستوردات المعفاة',
      en: 'Exempt purchases and imports',
      value: data('special.exempt_purchases_and_imports'),
      official_no: '04',
      verification: 'official_text',
    },
    {
      key: '12',
      section: 'totals',
      ar: 'الضريبة المستحقة: (5 + 9 + 11) − (1 + 2 + 3 + 10) إذا كانت موجبة',
      en: 'Tax payable: (5 + 9 + 11) − (1 + 2 + 3 + 10), when positive',
      tax: formula('POS(SUMT("5","9","11") - SUMT("1","2","3","10"))'),
      official_no: '12',
      verification: 'official_text',
    },
    {
      key: '13',
      section: 'totals',
      ar: 'رصيد دائن إذا كانت النتيجة سالبة',
      en: 'Credit in your favour, when negative',
      tax: formula('NEG(SUMT("5","9","11") - SUMT("1","2","3","10"))'),
      official_no: '13',
      verification: 'official_text',
    },
    {
      key: '14',
      section: 'totals',
      ar: 'استرداد الضريبة الخاصة عن السلع المصدّرة (إن طُلب؛ لا: صفر)',
      en: 'Refund of the special tax on exported goods (only if requested)',
      tax: questionNo(),
      official_no: '14',
      verification: 'official_text',
    },
    {
      key: '15',
      section: 'totals',
      ar: 'الرصيد المدور للفترة القادمة = 13 − 14',
      en: 'Balance carried to the next period = 13 − 14',
      tax: formula('T("13") - T("14")'),
      official_no: '15',
      official_ref: 'formula printed on the form: 13 - 14',
      verification: 'official_text',
    },
    {
      key: '10',
      section: 'adjustments',
      ar: 'حركة تعديل لصالح المسجل',
      en: 'Adjustment movement in favour of the registrant',
      tax: data('adjustments.registrant', undefined, { default: '0' }),
      official_no: '10',
      verification: 'official_text',
    },
    {
      key: '11',
      section: 'adjustments',
      ar: 'حركة تعديل لصالح الدائرة',
      en: 'Adjustment movement in favour of the department',
      tax: data('adjustments.department', undefined, { default: '0' }),
      official_no: '11',
      verification: 'official_text',
    },
  ]),
};

/* ------------------------------ generic VAT -------------------------- */

export const GENERIC_VAT_TEMPLATE: TemplateDef = {
  id: null,
  code: 'GENERIC_VAT',
  version: 1,
  status: 'active',
  regime_code: 'GENERIC_VAT',
  country_code: 'ZZ',
  tax_kind: 'vat',
  name_ar: 'إقرار ضريبة القيمة المضافة العام (نموذج قابل للتعديل)',
  name_en: 'Generic VAT return (editable starting point)',
  official_form_code: null,
  period_months: null,
  due_date_rule: { type: 'end_of_month_after', months: 1 },
  penalty_rule: null,
  net_payable_expr: 'T("12") - T("13")',
  carry_box: '15',
  checks: [
    {
      code: 'REFUND_EXCEEDS_CREDIT',
      expr: 'T("15") < 0',
      message_ar: 'مبلغ الاسترداد المطلوب أكبر من الرصيد الدائن.',
      message_en: 'The refund requested exceeds the credit.',
      blocking: true,
    },
  ],
  sources: [
    'Draft for any country: clone it, rename the boxes to the national form, set the due date rule and rates.',
  ],
  notes:
    'A single-rate or multi-rate VAT return with the usual boxes: taxable / zero-rated / exempt / non-taxable sales and exports, taxable purchases and imports, adjustments, credit brought forward, payable / credit / carry forward. It is a starting point, not any country’s official form.',
  is_system: true,
  boxes: boxes([
    {
      key: '1',
      section: 'sales',
      ar: 'المبيعات الخاضعة للضريبة (كل النسب)',
      en: 'Taxable sales (all rates)',
      value: data('sales.taxable', { rates: 'all' }),
      tax: data('sales.taxable', { rates: 'all' }),
    },
    {
      key: '2',
      section: 'sales',
      ar: 'المبيعات بنسبة الصفر',
      en: 'Zero-rated sales',
      value: data('sales.zero_rated'),
    },
    {
      key: '3',
      section: 'sales',
      ar: 'الصادرات',
      en: 'Exports',
      value: data('sales.export'),
    },
    {
      key: '4',
      section: 'sales',
      ar: 'المبيعات المعفاة',
      en: 'Exempt sales',
      value: data('sales.exempt'),
    },
    {
      key: '5',
      section: 'sales',
      ar: 'المبيعات خارج نطاق الضريبة',
      en: 'Non-taxable sales',
      value: data('sales.non_taxable'),
    },
    {
      key: '6',
      section: 'purchases',
      ar: 'المشتريات المحلية الخاضعة للضريبة',
      en: 'Taxable local purchases',
      value: data('purchases.taxable', { rates: 'all' }),
      tax: data('purchases.taxable', { rates: 'all' }),
    },
    {
      key: '7',
      section: 'purchases',
      ar: 'المستوردات الخاضعة للضريبة',
      en: 'Taxable imports',
      value: data('imports.taxable', { rates: 'all' }),
      tax: data('imports.taxable', { rates: 'all' }),
    },
    {
      key: '8',
      section: 'purchases',
      ar: 'المشتريات والمستوردات المعفاة',
      en: 'Exempt purchases and imports',
      value: data('purchases.exempt_and_imports'),
    },
    {
      key: '9',
      section: 'purchases',
      ar: 'الرصيد المدور من الفترة السابقة',
      en: 'Credit brought forward',
      tax: {
        kind: 'prior',
        prior_box: '15',
        prior_col: 'tax',
        prior_fallback: 'gl_opening_credit',
      },
    },
    {
      key: '10',
      section: 'adjustments',
      ar: 'تعديلات لصالح المكلف',
      en: 'Adjustments in favour of the taxpayer',
      tax: data('adjustments.registrant', undefined, { default: '0' }),
    },
    {
      key: '11',
      section: 'adjustments',
      ar: 'تعديلات لصالح الإدارة الضريبية',
      en: 'Adjustments in favour of the tax authority',
      tax: data('adjustments.department', undefined, { default: '0' }),
    },
    {
      key: '12',
      section: 'totals',
      ar: 'الضريبة المستحقة',
      en: 'Tax payable',
      tax: formula('POS(SUMT("1","11") - SUMT("6","7","9","10"))'),
    },
    {
      key: '13',
      section: 'totals',
      ar: 'رصيد دائن',
      en: 'Credit',
      tax: formula('NEG(SUMT("1","11") - SUMT("6","7","9","10"))'),
    },
    {
      key: '14',
      section: 'totals',
      ar: 'استرداد مطلوب (إن وُجد)',
      en: 'Refund requested (if any)',
      tax: questionNo(),
    },
    {
      key: '15',
      section: 'totals',
      ar: 'الرصيد المدور للفترة القادمة',
      en: 'Balance carried forward',
      tax: formula('T("13") - T("14")'),
    },
  ]),
};

export const SYSTEM_TEMPLATES: TemplateDef[] = [
  JO_GST_TEMPLATE,
  JO_SPECIAL_TEMPLATE,
  GENERIC_VAT_TEMPLATE,
];

/* ------------------------------ regimes ------------------------------ */

export interface RegimeSeed {
  code: string;
  country_code: string;
  tax_kind: TaxKind;
  name_ar: string;
  name_en: string;
  tax_name_ar: string;
  tax_name_en: string;
  authority_ar: string | null;
  authority_en: string | null;
  notes: string | null;
  rates: {
    code: string;
    name_ar: string;
    name_en: string;
    treatment: 'standard' | 'reduced' | 'zero_rated' | 'exempt' | 'special';
    rate_value: string;
    effective_from: string;
    source: string;
  }[];
}

export const SYSTEM_REGIMES: RegimeSeed[] = [
  {
    code: 'JO_GST',
    country_code: 'JO',
    tax_kind: 'sales_tax',
    name_ar: 'الضريبة العامة على المبيعات - الأردن',
    name_en: 'General sales tax - Jordan',
    tax_name_ar: 'الضريبة العامة على المبيعات',
    tax_name_en: 'General sales tax (GST)',
    authority_ar: 'دائرة ضريبة الدخل والمبيعات',
    authority_en: 'Income and Sales Tax Department (ISTD)',
    notes:
      'Law 6 of 1994 as amended. Rates are the owner’s setup (tax groups and rates); the list below is the reference of the return columns, not a replacement of that setup.',
    rates: [
      {
        code: 'STD16',
        name_ar: 'النسبة العامة 16%',
        name_en: 'General rate 16%',
        treatment: 'standard',
        rate_value: '16.0000',
        effective_from: '2000-01-01',
        source:
          'Law 6/1994 as amended by Law 29/2009, Art. 6: 16 per cent on the supply or importation of goods or services',
      },
      {
        code: 'RED10',
        name_ar: 'نسبة 10%',
        name_en: 'Rate 10%',
        treatment: 'reduced',
        rate_value: '10.0000',
        effective_from: '2000-01-01',
        source: 'Rate column of ISTD form CED:PR15.F12 (16 / 4 / 10 / other)',
      },
      {
        code: 'RED5',
        name_ar: 'نسبة 5%',
        name_en: 'Rate 5%',
        treatment: 'reduced',
        rate_value: '5.0000',
        effective_from: '2000-01-01',
        source:
          'ISTD page of goods taxed at 5% (السلع الخاضعة للضريبة بنسبة 5% 2022)',
      },
      {
        code: 'RED4',
        name_ar: 'نسبة 4%',
        name_en: 'Rate 4%',
        treatment: 'reduced',
        rate_value: '4.0000',
        effective_from: '2000-01-01',
        source: 'Rate column of ISTD form CED:PR15.F12 (16 / 4 / 10 / other)',
      },
      {
        code: 'ZERO',
        name_ar: 'نسبة الصفر',
        name_en: 'Zero rate',
        treatment: 'zero_rated',
        rate_value: '0.0000',
        effective_from: '2000-01-01',
        source:
          'Law 6/1994, Art. 7(a): goods in Schedule 2, supplies to free zones and exports',
      },
      {
        code: 'EXEMPT',
        name_ar: 'معفاة',
        name_en: 'Exempt',
        treatment: 'exempt',
        rate_value: '0.0000',
        effective_from: '2000-01-01',
        source: 'Law 6/1994, Art. 7(b): goods and services in Schedule 3',
      },
    ],
  },
  {
    code: 'JO_SPECIAL',
    country_code: 'JO',
    tax_kind: 'special',
    name_ar: 'الضريبة الخاصة - الأردن',
    name_en: 'Special sales tax - Jordan',
    tax_name_ar: 'الضريبة الخاصة',
    tax_name_en: 'Special sales tax (SST)',
    authority_ar: 'دائرة ضريبة الدخل والمبيعات',
    authority_en: 'Income and Sales Tax Department (ISTD)',
    notes:
      'Ad valorem or specific rates on the goods of Schedule 1, set by regulation and charged once, on import or first local supply. The rate of each goods group is entered under special tax groups.',
    rates: [],
  },
  {
    code: 'GENERIC_VAT',
    country_code: 'ZZ',
    tax_kind: 'vat',
    name_ar: 'ضريبة القيمة المضافة العامة (قالب لأي دولة)',
    name_en: 'Generic VAT (template for any country)',
    tax_name_ar: 'ضريبة القيمة المضافة',
    tax_name_en: 'Value added tax',
    authority_ar: null,
    authority_en: null,
    notes:
      'Clone this regime for a country that has no shipped regime and enter its rates.',
    rates: [],
  },
];
