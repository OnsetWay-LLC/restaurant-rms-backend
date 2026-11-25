import type { DataSourceCode } from './tax-engine.types';

/*
 * What every data source of a return template gives. The template
 * editor shows this list; the validator refuses a box column that asks
 * a source for a column it does not have.
 */
export interface SourceInfo {
  code: DataSourceCode;
  group:
    'sales' | 'purchases' | 'imports' | 'special' | 'adjustments' | 'ledger';
  columns: ('value' | 'tax')[];
  accepts_rates: boolean;
  accepts_target: boolean;
  /* the system record the figure comes from */
  origin: string;
  description_en: string;
  description_ar: string;
}

export const SOURCE_CATALOG: SourceInfo[] = [
  {
    code: 'sales.taxable',
    group: 'sales',
    columns: ['value', 'tax'],
    accepts_rates: true,
    accepts_target: false,
    origin:
      'output tax ledger (POS invoices and refunds, sales invoices, credit notes)',
    description_en:
      'Sales charged with tax at the rates of the box: taxable base and tax.',
    description_ar:
      'المبيعات الخاضعة للضريبة بنسب الخانة: الأساس الخاضع والضريبة.',
  },
  {
    code: 'sales.zero_rated',
    group: 'sales',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'output tax ledger, groups reported as zero-rated',
    description_en: 'Zero-rated sales (not exports, not non-taxable).',
    description_ar:
      'المبيعات بنسبة الصفر (غير الصادرات وغير الخارجة عن نطاق الضريبة).',
  },
  {
    code: 'sales.export',
    group: 'sales',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin:
      'output tax ledger, tax groups classed as export (tax_group_return_classes)',
    description_en:
      'Export sales: lines of the tax groups the owner classed as export.',
    description_ar: 'الصادرات: بنود مجموعات الضريبة التي صنّفها المالك كتصدير.',
  },
  {
    code: 'sales.non_taxable',
    group: 'sales',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'output tax ledger, tax groups classed as non-taxable',
    description_en:
      'Sales outside the scope of the tax (groups classed as non-taxable).',
    description_ar:
      'المبيعات غير الخاضعة للضريبة (مجموعات مصنّفة خارج نطاق الضريبة).',
  },
  {
    code: 'sales.exempt',
    group: 'sales',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'output tax ledger, exempt groups',
    description_en: 'Exempt sales.',
    description_ar: 'المبيعات المعفاة.',
  },
  {
    code: 'purchases.taxable',
    group: 'purchases',
    columns: ['value', 'tax'],
    accepts_rates: true,
    accepts_target: true,
    origin:
      'posted supplier invoices less supplier returns, with the accountant review',
    description_en:
      'Local purchases charged with tax at the rates of the box (eligible documents only).',
    description_ar:
      'المشتريات المحلية الخاضعة بنسب الخانة (المستندات المعتمدة للخصم فقط).',
  },
  {
    code: 'purchases.zero_rated',
    group: 'purchases',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'posted supplier invoices',
    description_en: 'Local purchases at the zero rate.',
    description_ar: 'المشتريات المحلية بنسبة الصفر.',
  },
  {
    code: 'purchases.exempt',
    group: 'purchases',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'posted supplier invoices',
    description_en: 'Exempt local purchases.',
    description_ar: 'المشتريات المحلية المعفاة.',
  },
  {
    code: 'purchases.exempt_and_imports',
    group: 'purchases',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'posted supplier invoices and customs declarations',
    description_en: 'Exempt purchases plus exempt imports.',
    description_ar: 'المشتريات المعفاة + المستوردات المعفاة.',
  },
  {
    code: 'imports.taxable',
    group: 'imports',
    columns: ['value', 'tax'],
    accepts_rates: true,
    accepts_target: false,
    origin: 'customs declarations (imports) with the accountant review',
    description_en:
      'Imports charged with tax at the rates of the box, tax paid at customs.',
    description_ar:
      'المستوردات الخاضعة بنسب الخانة والضريبة المدفوعة في الجمارك.',
  },
  {
    code: 'imports.zero_rated',
    group: 'imports',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'customs declarations',
    description_en: 'Imports at the zero rate.',
    description_ar: 'المستوردات بنسبة الصفر.',
  },
  {
    code: 'imports.services',
    group: 'imports',
    columns: ['value', 'tax'],
    accepts_rates: true,
    accepts_target: false,
    origin: 'customs register, declaration type imported_service',
    description_en: 'Imported services subject to the tax.',
    description_ar: 'الخدمات المستوردة الخاضعة للضريبة.',
  },
  {
    code: 'imports.deferred',
    group: 'imports',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'customs declarations flagged tax-deferred',
    description_en:
      'Imports whose tax payment is deferred (value only; their tax is not deducted).',
    description_ar:
      'المستوردات المؤجلة توريد ضريبتها (القيمة فقط؛ ضريبتها لا تُخصم).',
  },
  {
    code: 'imports.exempt',
    group: 'imports',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'customs declarations',
    description_en: 'Exempt imports.',
    description_ar: 'المستوردات المعفاة.',
  },
  {
    code: 'special.purchases',
    group: 'special',
    columns: ['value', 'tax'],
    accepts_rates: false,
    accepts_target: false,
    origin:
      'supplier invoice lines of inventory items tagged with a special-tax group',
    description_en:
      'Local purchases of special-tax goods; the tax is the group rate applied to the value.',
    description_ar:
      'مشتريات محلية لسلع خاضعة للضريبة الخاصة؛ الضريبة = نسبة المجموعة على القيمة.',
  },
  {
    code: 'special.imports',
    group: 'special',
    columns: ['value', 'tax'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'customs declaration lines carrying a special-tax group',
    description_en:
      'Imports of special-tax goods; the tax is the amount stated on the customs line.',
    description_ar:
      'مستوردات سلع خاضعة للضريبة الخاصة؛ الضريبة = المبلغ المسجّل في بند الجمارك.',
  },
  {
    code: 'special.exempt_purchases_and_imports',
    group: 'special',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'special-tax lines treated as exempt',
    description_en: 'Exempt purchases and imports of special-tax goods.',
    description_ar: 'مشتريات ومستوردات معفاة من سلع الضريبة الخاصة.',
  },
  {
    code: 'special.sales',
    group: 'special',
    columns: ['value', 'tax'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'sales lines of menu items tagged with a special-tax group',
    description_en:
      'Local sales of special-tax goods; the tax is the group rate applied to the value (or quantity).',
    description_ar:
      'مبيعات محلية لسلع خاضعة للضريبة الخاصة؛ الضريبة = نسبة المجموعة على القيمة (أو الكمية).',
  },
  {
    code: 'special.sales_zero_rated',
    group: 'special',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'sales lines of special-tax items in zero-rated groups',
    description_en: 'Zero-rated sales of special-tax goods.',
    description_ar: 'مبيعات بنسبة الصفر لسلع الضريبة الخاصة.',
  },
  {
    code: 'special.exports',
    group: 'special',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'sales lines of special-tax items in export groups',
    description_en: 'Exports of special-tax goods.',
    description_ar: 'صادرات سلع الضريبة الخاصة.',
  },
  {
    code: 'special.sales_exempt',
    group: 'special',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'sales lines of special-tax items in exempt groups',
    description_en: 'Exempt local sales of special-tax goods.',
    description_ar: 'مبيعات محلية معفاة لسلع الضريبة الخاصة.',
  },
  {
    code: 'adjustments.registrant',
    group: 'adjustments',
    columns: ['tax'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'tax adjustments register (in favour of the registrant)',
    description_en:
      'Adjustment movements in favour of the registrant dated in the period.',
    description_ar: 'حركات التعديل لصالح المسجل ضمن الفترة.',
  },
  {
    code: 'adjustments.department',
    group: 'adjustments',
    columns: ['tax'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'tax adjustments register (in favour of the tax department)',
    description_en:
      'Adjustment movements in favour of the tax department dated in the period.',
    description_ar: 'حركات التعديل لصالح الدائرة ضمن الفترة.',
  },
  {
    code: 'gl.net_sales',
    group: 'ledger',
    columns: ['value'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'general ledger: sales accounts net of discounts and returns',
    description_en:
      'Net sales per the general ledger (for countries whose boxes follow the books).',
    description_ar: 'صافي المبيعات حسب الأستاذ العام.',
  },
  {
    code: 'gl.output_tax',
    group: 'ledger',
    columns: ['tax'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'general ledger: output VAT accounts',
    description_en: 'Net output tax per the general ledger.',
    description_ar: 'صافي ضريبة المخرجات حسب الأستاذ العام.',
  },
  {
    code: 'gl.input_tax',
    group: 'ledger',
    columns: ['tax'],
    accepts_rates: false,
    accepts_target: false,
    origin: 'general ledger: input VAT accounts',
    description_en: 'Net input tax per the general ledger.',
    description_ar: 'صافي ضريبة المدخلات حسب الأستاذ العام.',
  },
];

export const SOURCE_BY_CODE: Map<string, SourceInfo> = new Map(
  SOURCE_CATALOG.map((info) => [info.code, info]),
);

/* the sources whose rate columns are exclusive among sibling boxes */
export const RATE_SOURCES: DataSourceCode[] = [
  'sales.taxable',
  'purchases.taxable',
  'imports.taxable',
  'imports.services',
];
