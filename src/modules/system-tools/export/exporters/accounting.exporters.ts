import { OutputTaxLedgerQueryDto } from '../../../accounting/tax-ledger/dto/output-tax-ledger-query.dto';
import { OutputTaxLedgerService } from '../../../accounting/tax-ledger/output-tax-ledger.service';
import { ListJournalEntriesQueryDto } from '../../../accounting/journal-entries/dto/list-journal-entries-query.dto';
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import {
  BalanceSheetQueryDto,
  IncomeStatementQueryDto,
  PeriodReportQueryDto,
} from '../../../accounting/reports/dto/financial-statements-query.dto';
import { TrialBalanceQueryDto } from '../../../accounting/reports/dto/trial-balance-query.dto';
import { FinancialStatementsService } from '../../../accounting/reports/financial-statements.service';
import type { StatementSection } from '../../../accounting/reports/financial-statements.types';
import { ReportsService } from '../../../accounting/reports/reports.service';
import type { Row } from '../../common/rows';
import type { ExportColumn, ExporterDef } from '../export.types';

import { BRANCH_FILTER, FROM_FILTER, TO_FILTER, col, fd } from './helpers';

const OUTPUT_TAX_MAX_ROWS = 50000;

const BOOK_FILTER = fd(
  'book_branch_id',
  'uuid',
  'Accounting book (branch); default = the mother book.',
);

const LINE_COLUMNS: ExportColumn[] = [
  col('section', 'Section', 'القسم', 'text', { width: 28 }),
  col('line_type', 'Line type', 'نوع السطر'),
  col('group_code', 'Group code', 'رمز المجموعة'),
  col('group_name', 'Group', 'المجموعة', 'text', { width: 30 }),
  col('account_code', 'Account code', 'رمز الحساب'),
  col('account_name', 'Account', 'الحساب', 'text', { width: 34 }),
  col('amount', 'Amount', 'المبلغ', 'money'),
];

const KEY_VALUE_COLUMNS: ExportColumn[] = [
  col('label', 'Item', 'البند', 'text', { width: 34 }),
  col('value', 'Value', 'القيمة', 'text', { width: 24 }),
];

/* sections > groups > accounts become flat rows with their totals */
function flattenSections(sections: StatementSection[]): Row[] {
  const rows: Row[] = [];

  for (const section of sections) {
    for (const group of section.groups) {
      for (const account of group.accounts) {
        rows.push({
          section: section.label,
          line_type: 'account',
          group_code: group.code,
          group_name: group.name,
          account_code: account.code,
          account_name: account.name,
          amount: account.amount,
        });
      }

      rows.push({
        section: section.label,
        line_type: 'group_total',
        group_code: group.code,
        group_name: group.name,
        amount: group.amount,
      });
    }

    rows.push({
      section: section.label,
      line_type: 'section_total',
      amount: section.total,
    });
  }

  return rows;
}

function keyValues(pairs: [string, unknown][]): Row[] {
  return pairs.map(([label, value]) => ({
    label,
    value:
      value === null || value === undefined
        ? ''
        : typeof value === 'string' ||
            typeof value === 'number' ||
            typeof value === 'boolean'
          ? String(value)
          : JSON.stringify(value),
  }));
}

export const ACCOUNTING_EXPORTERS: ExporterDef[] = [
  {
    key: 'journal-entries',
    title: 'Journal entries',
    title_ar: 'قيود اليومية',
    module: 'accounting',
    permission: 'acc.journal-entry.view',
    filters: [
      BOOK_FILTER,
      fd('status', 'enum', 'Entry status.'),
      fd('entry_type', 'enum', 'Entry type.'),
      fd('account_id', 'uuid', 'Entries touching one account.'),
      BRANCH_FILTER,
      FROM_FILTER,
      TO_FILTER,
      fd('search', 'string', 'Entry number or description.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(JournalEntriesService);
      const { rows, truncated } = await ctx.pages(
        ListJournalEntriesQueryDto,
        filters,
        100,
        (query) => service.listEntries(query, ctx.user),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Journal entries',
            name_ar: 'قيود اليومية',
            rows,
            columns: [
              col('entry_number', 'Entry no.', 'رقم القيد'),
              col('entry_date', 'Date', 'التاريخ', 'date'),
              col('entry_type', 'Type', 'النوع'),
              col('status', 'Status', 'الحالة'),
              col('description', 'Description', 'البيان', 'text', {
                width: 44,
              }),
              col('source_module', 'Source', 'المصدر'),
              col('total_debit', 'Debit', 'مدين', 'money'),
              col('total_credit', 'Credit', 'دائن', 'money'),
              col('created_at', 'Created at', 'تاريخ الإنشاء', 'datetime'),
              col('posted_at', 'Posted at', 'تاريخ الترحيل', 'datetime'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'trial-balance',
    title: 'Trial balance',
    title_ar: 'ميزان المراجعة',
    module: 'accounting',
    permission: 'acc.trial-balance.view',
    filters: [
      BOOK_FILTER,
      FROM_FILTER,
      TO_FILTER,
      BRANCH_FILTER,
      fd('closing_mode', 'enum', 'after_closing (default) | before_closing.'),
      fd('hide_zero', 'boolean', 'Hide accounts with all-zero amounts.'),
    ],
    load: async (filters, ctx) => {
      const view = await ctx
        .get(ReportsService)
        .getTrialBalance(
          await ctx.query(TrialBalanceQueryDto, filters),
          ctx.user,
        );
      const rows: Row[] = view.accounts.map((account) => ({ ...account }));

      rows.push({
        code: '',
        name: 'TOTAL',
        ...view.totals,
      });

      return {
        sheets: [
          {
            name: 'Trial balance',
            name_ar: 'ميزان المراجعة',
            rows,
            columns: [
              col('code', 'Code', 'الرمز'),
              col('name', 'Account', 'الحساب', 'text', { width: 38 }),
              col('account_type', 'Type', 'النوع'),
              col('level', 'Level', 'المستوى', 'integer'),
              col('opening_debit', 'Opening debit', 'افتتاحي مدين', 'money'),
              col('opening_credit', 'Opening credit', 'افتتاحي دائن', 'money'),
              col('period_debit', 'Period debit', 'حركة مدين', 'money'),
              col('period_credit', 'Period credit', 'حركة دائن', 'money'),
              col('closing_debit', 'Closing debit', 'ختامي مدين', 'money'),
              col('closing_credit', 'Closing credit', 'ختامي دائن', 'money'),
            ],
          },
          {
            name: 'Summary',
            name_ar: 'الملخص',
            columns: KEY_VALUE_COLUMNS,
            rows: keyValues([
              ['From', view.from],
              ['To', view.to],
              ['Book', view.book_branch_id],
              ['Balanced', view.is_balanced],
              ['Difference', view.difference],
            ]),
          },
        ],
      };
    },
  },
  {
    key: 'income-statement',
    title: 'Income statement',
    title_ar: 'قائمة الدخل',
    module: 'accounting',
    permission: 'acc.trial-balance.view',
    filters: [
      BOOK_FILTER,
      FROM_FILTER,
      TO_FILTER,
      BRANCH_FILTER,
      fd('hide_zero', 'boolean', 'Hide zero accounts.'),
    ],
    load: async (filters, ctx) => {
      const view = await ctx
        .get(FinancialStatementsService)
        .getIncomeStatement(
          await ctx.query(IncomeStatementQueryDto, filters),
          ctx.user,
        );

      return {
        sheets: [
          {
            name: 'Income statement',
            name_ar: 'قائمة الدخل',
            columns: LINE_COLUMNS,
            rows: flattenSections(view.sections),
          },
          {
            name: 'Summary',
            name_ar: 'الملخص',
            columns: KEY_VALUE_COLUMNS,
            rows: keyValues([
              ['From', view.from],
              ['To', view.to],
              ['Net sales', view.summary.net_sales],
              ['Cost of sales', view.summary.cost_of_sales],
              ['Gross profit', view.summary.gross_profit],
              ['Gross margin %', view.summary.gross_margin_pct],
              ['Operating expenses', view.summary.operating_expenses],
              ['Operating profit', view.summary.operating_profit],
              ['Financial expenses', view.summary.financial_expenses],
              ['Other income', view.summary.other_income],
              ['Other expenses', view.summary.other_expenses],
              ['Net income', view.summary.net_income],
            ]),
          },
        ],
      };
    },
  },
  {
    key: 'balance-sheet',
    title: 'Balance sheet',
    title_ar: 'الميزانية العمومية',
    module: 'accounting',
    permission: 'acc.trial-balance.view',
    filters: [
      BOOK_FILTER,
      fd('as_of', 'date', 'Balance date (default: today).'),
      BRANCH_FILTER,
      fd('hide_zero', 'boolean', 'Hide zero accounts.'),
    ],
    load: async (filters, ctx) => {
      const view = await ctx
        .get(FinancialStatementsService)
        .getBalanceSheet(
          await ctx.query(BalanceSheetQueryDto, filters),
          ctx.user,
        );

      return {
        sheets: [
          {
            name: 'Balance sheet',
            name_ar: 'الميزانية',
            columns: LINE_COLUMNS,
            rows: flattenSections(view.sections),
          },
          {
            name: 'Summary',
            name_ar: 'الملخص',
            columns: KEY_VALUE_COLUMNS,
            rows: keyValues([
              ['As of', view.as_of],
              ['Current result', view.current_result],
              ['Total assets', view.total_assets],
              ['Total liabilities', view.total_liabilities],
              ['Total equity', view.total_equity],
              [
                'Total liabilities and equity',
                view.total_liabilities_and_equity,
              ],
              ['Balanced', view.is_balanced],
              ['Difference', view.difference],
            ]),
          },
        ],
      };
    },
  },
  {
    key: 'cash-flow',
    title: 'Cash flow statement',
    title_ar: 'قائمة التدفقات النقدية',
    module: 'accounting',
    permission: 'acc.trial-balance.view',
    filters: [
      BOOK_FILTER,
      { ...FROM_FILTER, required: true },
      { ...TO_FILTER, required: true },
      BRANCH_FILTER,
      fd('hide_zero', 'boolean', 'Hide zero accounts.'),
    ],
    load: async (filters, ctx) => {
      const view = await ctx
        .get(FinancialStatementsService)
        .getCashFlow(await ctx.query(PeriodReportQueryDto, filters), ctx.user);

      return {
        sheets: [
          {
            name: 'Cash flow',
            name_ar: 'التدفقات النقدية',
            columns: LINE_COLUMNS,
            rows: flattenSections(view.sections),
          },
          {
            name: 'Summary',
            name_ar: 'الملخص',
            columns: KEY_VALUE_COLUMNS,
            rows: keyValues([
              ['From', view.from],
              ['To', view.to],
              ['Net income', view.net_income],
              ['Opening cash', view.opening_cash],
              ['Net change', view.net_change],
              ['Closing cash', view.closing_cash],
              ['Difference', view.difference],
            ]),
          },
        ],
      };
    },
  },
  {
    key: 'equity-changes',
    title: 'Changes in equity',
    title_ar: 'قائمة التغيرات في حقوق الملكية',
    module: 'accounting',
    permission: 'acc.trial-balance.view',
    filters: [
      BOOK_FILTER,
      { ...FROM_FILTER, required: true },
      { ...TO_FILTER, required: true },
      BRANCH_FILTER,
    ],
    load: async (filters, ctx) => {
      const view = await ctx
        .get(FinancialStatementsService)
        .getEquityChanges(
          await ctx.query(PeriodReportQueryDto, filters),
          ctx.user,
        );
      const rows: Row[] = view.rows.map((row) => ({ ...row }));

      rows.push({
        label: 'TOTAL',
        opening: view.total_opening,
        additions: view.total_additions,
        deductions: view.total_deductions,
        closing: view.total_closing,
      });

      return {
        sheets: [
          {
            name: 'Equity changes',
            name_ar: 'حقوق الملكية',
            rows,
            columns: [
              col('code', 'Code', 'الرمز'),
              col('label', 'Item', 'البند', 'text', { width: 34 }),
              col('opening', 'Opening', 'الافتتاحي', 'money'),
              col('additions', 'Additions', 'الإضافات', 'money'),
              col('deductions', 'Deductions', 'الاستقطاعات', 'money'),
              col('closing', 'Closing', 'الختامي', 'money'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'output-tax-ledger',
    title: 'Output tax ledger (sales)',
    title_ar: 'سجل ضريبة المبيعات',
    module: 'accounting',
    permission: 'acc.trial-balance.view',
    filters: [
      BOOK_FILTER,
      { ...FROM_FILTER, required: true },
      { ...TO_FILTER, required: true },
      BRANCH_FILTER,
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(OutputTaxLedgerService);
      const query = await ctx.query(OutputTaxLedgerQueryDto, filters, {
        page: 1,
        page_size: 500,
      });
      const rows: Row[] = [];
      let summary: Row[] = [];
      let truncated = false;

      for (let page = 1; ; page += 1) {
        query.page = page;

        const view = await service.report(query, ctx.user);

        if (page === 1) {
          summary = view.summary.map((entry) => ({ ...entry }));
        }

        rows.push(...view.documents.items.map((entry) => ({ ...entry })));

        if (
          view.documents.items.length === 0 ||
          rows.length >= view.documents.total
        ) {
          break;
        }

        if (rows.length >= OUTPUT_TAX_MAX_ROWS) {
          truncated = true;
          break;
        }
      }

      return {
        truncated,
        sheets: [
          {
            name: 'Output tax',
            name_ar: 'ضريبة المبيعات',
            rows,
            columns: [
              col('document_type', 'Type', 'النوع'),
              col('document_number', 'Document', 'المستند'),
              col('document_date', 'Date', 'التاريخ', 'date'),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('party_name', 'Customer', 'العميل', 'text', { width: 30 }),
              col('net_amount', 'Net', 'الصافي', 'money'),
              col('tax_amount', 'Tax', 'الضريبة', 'money'),
              col('gl_tax', 'Tax in GL', 'الضريبة بالأستاذ', 'money'),
              col('rounding', 'Rounding', 'الفرق', 'money'),
            ],
          },
          {
            name: 'Summary',
            name_ar: 'الملخص',
            rows: summary,
            columns: [
              col('tax_treatment', 'Treatment', 'المعالجة'),
              col('tax_group_code', 'Tax group', 'مجموعة الضريبة'),
              col('tax_rate', 'Rate', 'النسبة', 'number'),
              col('taxable_base', 'Taxable base', 'الأساس الخاضع', 'money'),
              col('zero_rated_amount', 'Zero rated', 'صفرية', 'money'),
              col('exempt_amount', 'Exempt', 'معفاة', 'money'),
              col('unknown_amount', 'Unclassified', 'غير مصنفة', 'money'),
              col('tax_amount', 'Tax', 'الضريبة', 'money'),
              col('net_amount', 'Net', 'الصافي', 'money'),
              col('documents', 'Documents', 'المستندات', 'integer'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'vat-return',
    title: 'VAT return summary',
    title_ar: 'ملخص الإقرار الضريبي',
    module: 'accounting',
    permission: 'acc.trial-balance.view',
    filters: [
      BOOK_FILTER,
      { ...FROM_FILTER, required: true },
      { ...TO_FILTER, required: true },
      BRANCH_FILTER,
    ],
    load: async (filters, ctx) => {
      const view = await ctx
        .get(FinancialStatementsService)
        .getTaxReturn(await ctx.query(PeriodReportQueryDto, filters), ctx.user);

      return {
        sheets: [
          {
            name: 'VAT return',
            name_ar: 'الإقرار الضريبي',
            columns: KEY_VALUE_COLUMNS,
            rows: keyValues([
              ['From', view.from],
              ['To', view.to],
              ['Net sales', view.net_sales],
              ['Output VAT collected', view.output_vat.collected],
              ['Output VAT reductions', view.output_vat.reductions],
              ['Output VAT net', view.output_vat.net],
              ['Input VAT claimed', view.input_vat.claimed],
              ['Input VAT reductions', view.input_vat.reductions],
              ['Input VAT net', view.input_vat.net],
              ['Net VAT for the period', view.net_vat_for_period],
              ['Opening balance', view.opening_balance],
              ['Paid to authority', view.settlements.paid],
              ['Refunded by authority', view.settlements.refunded],
              ['Closing balance', view.closing_balance],
              ['VAT accounts mapped', view.vat_accounts_mapped],
            ]),
          },
        ],
      };
    },
  },
];
