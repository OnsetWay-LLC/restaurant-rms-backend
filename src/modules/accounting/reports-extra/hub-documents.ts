import type {
  PrintCell,
  PrintColumn,
  PrintDocument,
  PrintFilterLine,
} from '../../reports-registry/print/report-print.types';
import type { PaginatedJournalEntries } from '../journal-entries/journal-entries.types';
import type {
  BalanceSheetView,
  CashFlowView,
  EquityChangesView,
  IncomeStatementView,
  StatementSection,
} from '../reports/financial-statements.types';
import type {
  GeneralLedgerView,
  LedgerOverviewView,
  TrialBalanceView,
} from '../reports/reports.types';
import type { CalculatedReturn } from '../tax-returns/tax-return.types';
import type { OutputTaxLedgerView } from '../tax-ledger/output-tax-ledger.types';

import type {
  HubLang,
  PostClosingTrialBalanceView,
  SalesTaxHubRow,
  TrialBalanceByLevelView,
  YearOverYearView,
} from './report-hub.types';

type Row = Record<string, PrintCell>;

export function pick(lang: HubLang, ar: string, en: string): string {
  return lang === 'ar' ? ar : en;
}

function filterLines(
  lang: HubLang,
  entries: [string, string, string | null | undefined][],
): PrintFilterLine[] {
  return entries
    .filter(
      ([, , value]) => value !== null && value !== undefined && value !== '',
    )
    .map(([ar, en, value]) => ({
      label: pick(lang, ar, en),
      value: String(value),
    }));
}

function indentName(level: number, name: string): string {
  return `${'    '.repeat(Math.max(0, level - 1))}${name}`;
}

function codeNameColumns(lang: HubLang): PrintColumn[] {
  return [
    { key: 'code', label: pick(lang, 'رمز الحساب', 'Account code') },
    { key: 'name', label: pick(lang, 'اسم الحساب', 'Account name') },
  ];
}

/* ---------------------------- trial balance ---------------------------- */

const TB_COLUMNS = (lang: HubLang): PrintColumn[] => [
  ...codeNameColumns(lang),
  {
    key: 'opening_debit',
    label: pick(lang, 'افتتاحي مدين', 'Opening debit'),
    type: 'money',
  },
  {
    key: 'opening_credit',
    label: pick(lang, 'افتتاحي دائن', 'Opening credit'),
    type: 'money',
  },
  {
    key: 'period_debit',
    label: pick(lang, 'حركة مدين', 'Period debit'),
    type: 'money',
  },
  {
    key: 'period_credit',
    label: pick(lang, 'حركة دائن', 'Period credit'),
    type: 'money',
  },
  {
    key: 'closing_debit',
    label: pick(lang, 'ختامي مدين', 'Closing debit'),
    type: 'money',
  },
  {
    key: 'closing_credit',
    label: pick(lang, 'ختامي دائن', 'Closing credit'),
    type: 'money',
  },
];

export function trialBalanceDoc(
  view: TrialBalanceView,
  lang: HubLang,
): PrintDocument {
  return {
    title: pick(lang, 'ميزان المراجعة', 'Trial balance'),
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
    ]),
    columns: TB_COLUMNS(lang),
    rows: view.accounts.map((a): Row => ({
      code: a.code,
      name: indentName(a.level, a.names[lang] ?? a.name),
      opening_debit: a.opening_debit,
      opening_credit: a.opening_credit,
      period_debit: a.period_debit,
      period_credit: a.period_credit,
      closing_debit: a.closing_debit,
      closing_credit: a.closing_credit,
    })),
    totals: { ...view.totals },
    totals_label: pick(lang, 'الإجمالي', 'Total'),
    note: view.is_balanced
      ? null
      : pick(
          lang,
          `الميزان غير متوازن، الفرق ${view.difference}`,
          `Out of balance by ${view.difference}`,
        ),
    lang,
    orientation: 'landscape',
  };
}

export function trialBalanceLevelsDoc(
  view: TrialBalanceByLevelView,
  lang: HubLang,
  names: Map<string, string>,
): PrintDocument {
  return {
    title: pick(lang, 'ميزان المراجعة بالمستويات', 'Trial balance by level'),
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
      ['العمق', 'Depth', String(view.depth)],
    ]),
    columns: TB_COLUMNS(lang),
    rows: view.rows.map((r): Row => ({
      code: r.code,
      name: indentName(r.level, names.get(r.account_id) ?? r.name),
      opening_debit: r.opening_debit,
      opening_credit: r.opening_credit,
      period_debit: r.period_debit,
      period_credit: r.period_credit,
      closing_debit: r.closing_debit,
      closing_credit: r.closing_credit,
    })),
    totals: { ...view.totals },
    totals_label: pick(lang, 'إجمالي الدفتر', 'Book total'),
    note: view.is_balanced
      ? null
      : pick(lang, `الفرق ${view.difference}`, `Difference ${view.difference}`),
    lang,
    orientation: 'landscape',
  };
}

export function ledgerOverviewDoc(
  view: LedgerOverviewView,
  lang: HubLang,
): PrintDocument {
  return {
    title: pick(lang, 'الدفتر العام', 'General ledger'),
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
    ]),
    columns: [
      ...codeNameColumns(lang),
      {
        key: 'opening_balance',
        label: pick(lang, 'الرصيد الافتتاحي', 'Opening balance'),
        type: 'money',
      },
      { key: 'opening_side', label: pick(lang, 'الجهة', 'Side') },
      {
        key: 'period_debit',
        label: pick(lang, 'حركة مدين', 'Period debit'),
        type: 'money',
      },
      {
        key: 'period_credit',
        label: pick(lang, 'حركة دائن', 'Period credit'),
        type: 'money',
      },
      {
        key: 'closing_balance',
        label: pick(lang, 'الرصيد الختامي', 'Closing balance'),
        type: 'money',
      },
      { key: 'closing_side', label: pick(lang, 'الجهة', 'Side') },
    ],
    rows: view.accounts.map((a): Row => ({
      code: a.code,
      name: indentName(a.level, a.names[lang] ?? a.name),
      opening_balance: a.opening_balance,
      opening_side: a.opening_side,
      period_debit: a.period_debit,
      period_credit: a.period_credit,
      closing_balance: a.closing_balance,
      closing_side: a.closing_side,
    })),
    lang,
    orientation: 'landscape',
  };
}

/* the movements of one account (account statement) */
export function accountStatementDoc(
  view: GeneralLedgerView,
  lang: HubLang,
): PrintDocument {
  return {
    title: `${pick(lang, 'كشف حساب', 'Account statement')} ${view.account.code} ${view.account.names[lang] ?? view.account.name}`,
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
      [
        'الرصيد الافتتاحي',
        'Opening balance',
        `${view.opening_balance} ${view.opening_side}`,
      ],
    ]),
    columns: [
      { key: 'entry_date', label: pick(lang, 'التاريخ', 'Date'), type: 'date' },
      { key: 'entry_number', label: pick(lang, 'رقم القيد', 'Entry no.') },
      { key: 'description', label: pick(lang, 'البيان', 'Description') },
      { key: 'debit', label: pick(lang, 'مدين', 'Debit'), type: 'money' },
      { key: 'credit', label: pick(lang, 'دائن', 'Credit'), type: 'money' },
      {
        key: 'running_balance',
        label: pick(lang, 'الرصيد', 'Balance'),
        type: 'money',
      },
    ],
    rows: view.items.map((i): Row => ({
      entry_date: i.entry_date,
      entry_number: i.entry_number,
      description: i.line_description ?? i.entry_description,
      debit: i.debit,
      credit: i.credit,
      running_balance: i.running_balance,
    })),
    totals: {
      debit: view.period_debit,
      credit: view.period_credit,
      running_balance: view.closing_balance,
    },
    totals_label: pick(
      lang,
      'الإجمالي / الرصيد الختامي',
      'Total / closing balance',
    ),
    lang,
    orientation: 'portrait',
  };
}

export function journalDoc(
  page: PaginatedJournalEntries,
  lang: HubLang,
): PrintDocument {
  return {
    title: pick(lang, 'دفتر اليومية', 'Journal'),
    columns: [
      { key: 'entry_date', label: pick(lang, 'التاريخ', 'Date'), type: 'date' },
      { key: 'entry_number', label: pick(lang, 'رقم القيد', 'Entry no.') },
      { key: 'entry_type', label: pick(lang, 'النوع', 'Type') },
      { key: 'status', label: pick(lang, 'الحالة', 'Status') },
      { key: 'description', label: pick(lang, 'البيان', 'Description') },
      { key: 'total_debit', label: pick(lang, 'مدين', 'Debit'), type: 'money' },
      {
        key: 'total_credit',
        label: pick(lang, 'دائن', 'Credit'),
        type: 'money',
      },
    ],
    rows: page.items.map((e): Row => ({
      entry_date: e.entry_date,
      entry_number: e.entry_number,
      entry_type: e.entry_type,
      status: e.status,
      description: e.description,
      total_debit: e.total_debit,
      total_credit: e.total_credit,
    })),
    lang,
    orientation: 'landscape',
  };
}

/* ------------------------- financial statements ------------------------ */

const STATEMENT_COLUMNS = (lang: HubLang): PrintColumn[] => [
  { key: 'code', label: pick(lang, 'الرمز', 'Code') },
  { key: 'name', label: pick(lang, 'البند', 'Item') },
  { key: 'amount', label: pick(lang, 'المبلغ', 'Amount'), type: 'money' },
];

function sectionRows(sections: StatementSection[]): Row[] {
  const rows: Row[] = [];

  for (const section of sections) {
    rows.push({ code: '', name: section.label, amount: section.total });

    for (const group of section.groups) {
      rows.push({
        code: group.code,
        name: `  ${group.name}`,
        amount: group.amount,
      });

      for (const account of group.accounts) {
        rows.push({
          code: account.code,
          name: `      ${account.name}`,
          amount: account.amount,
        });
      }
    }
  }

  return rows;
}

export function incomeStatementDoc(
  view: IncomeStatementView,
  lang: HubLang,
): PrintDocument {
  const s = view.summary;
  const rows = sectionRows(view.sections);

  rows.push(
    {
      code: '',
      name: pick(lang, 'صافي المبيعات', 'Net sales'),
      amount: s.net_sales,
    },
    {
      code: '',
      name: pick(lang, 'تكلفة المبيعات', 'Cost of sales'),
      amount: s.cost_of_sales,
    },
    {
      code: '',
      name: pick(lang, 'مجمل الربح', 'Gross profit'),
      amount: s.gross_profit,
    },
    {
      code: '',
      name: pick(lang, 'المصروفات التشغيلية', 'Operating expenses'),
      amount: s.operating_expenses,
    },
    {
      code: '',
      name: pick(lang, 'الربح التشغيلي', 'Operating profit'),
      amount: s.operating_profit,
    },
    {
      code: '',
      name: pick(lang, 'صافي الربح', 'Net income'),
      amount: s.net_income,
    },
  );

  return {
    title: pick(lang, 'قائمة الدخل', 'Income statement'),
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
    ]),
    columns: STATEMENT_COLUMNS(lang),
    rows,
    lang,
    orientation: 'portrait',
  };
}

export function balanceSheetDoc(
  view: BalanceSheetView,
  lang: HubLang,
): PrintDocument {
  const rows = sectionRows(view.sections);

  rows.push(
    {
      code: '',
      name: pick(lang, 'نتيجة الفترة غير المقفلة', 'Current result'),
      amount: view.current_result,
    },
    {
      code: '',
      name: pick(lang, 'إجمالي الأصول', 'Total assets'),
      amount: view.total_assets,
    },
    {
      code: '',
      name: pick(lang, 'إجمالي الالتزامات', 'Total liabilities'),
      amount: view.total_liabilities,
    },
    {
      code: '',
      name: pick(lang, 'إجمالي حقوق الملكية', 'Total equity'),
      amount: view.total_equity,
    },
    {
      code: '',
      name: pick(
        lang,
        'إجمالي الالتزامات وحقوق الملكية',
        'Total liabilities and equity',
      ),
      amount: view.total_liabilities_and_equity,
    },
  );

  return {
    title: pick(lang, 'قائمة المركز المالي', 'Statement of financial position'),
    filters: filterLines(lang, [['بتاريخ', 'As of', view.as_of]]),
    columns: STATEMENT_COLUMNS(lang),
    rows,
    note: view.is_balanced
      ? null
      : pick(lang, `الفرق ${view.difference}`, `Difference ${view.difference}`),
    lang,
    orientation: 'portrait',
  };
}

export function cashFlowDoc(view: CashFlowView, lang: HubLang): PrintDocument {
  const rows: Row[] = [
    {
      code: '',
      name: pick(lang, 'صافي الدخل', 'Net income'),
      amount: view.net_income,
    },
  ];

  rows.push(...sectionRows(view.sections));
  rows.push(
    {
      code: '',
      name: pick(lang, 'النقد أول المدة', 'Opening cash'),
      amount: view.opening_cash,
    },
    {
      code: '',
      name: pick(lang, 'صافي التغير', 'Net change'),
      amount: view.net_change,
    },
    {
      code: '',
      name: pick(lang, 'النقد آخر المدة', 'Closing cash'),
      amount: view.closing_cash,
    },
  );

  return {
    title: pick(lang, 'قائمة التدفقات النقدية', 'Cash flow statement'),
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
    ]),
    columns: STATEMENT_COLUMNS(lang),
    rows,
    note:
      view.difference === '0.0000'
        ? null
        : pick(
            lang,
            `فرق التسوية ${view.difference}`,
            `Reconciliation difference ${view.difference}`,
          ),
    lang,
    orientation: 'portrait',
  };
}

export function equityChangesDoc(
  view: EquityChangesView,
  lang: HubLang,
): PrintDocument {
  return {
    title: pick(
      lang,
      'قائمة التغير في حقوق الملكية',
      'Statement of changes in equity',
    ),
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
    ]),
    columns: [
      { key: 'code', label: pick(lang, 'الرمز', 'Code') },
      { key: 'label', label: pick(lang, 'البند', 'Item') },
      {
        key: 'opening',
        label: pick(lang, 'الرصيد الافتتاحي', 'Opening'),
        type: 'money',
      },
      {
        key: 'additions',
        label: pick(lang, 'الإضافات', 'Additions'),
        type: 'money',
      },
      {
        key: 'deductions',
        label: pick(lang, 'الخصومات', 'Deductions'),
        type: 'money',
      },
      {
        key: 'closing',
        label: pick(lang, 'الرصيد الختامي', 'Closing'),
        type: 'money',
      },
    ],
    rows: view.rows.map((r): Row => ({
      code: r.code,
      label: r.label,
      opening: r.opening,
      additions: r.additions,
      deductions: r.deductions,
      closing: r.closing,
    })),
    totals: {
      opening: view.total_opening,
      additions: view.total_additions,
      deductions: view.total_deductions,
      closing: view.total_closing,
    },
    totals_label: pick(lang, 'الإجمالي', 'Total'),
    lang,
    orientation: 'landscape',
  };
}

/* ------------------------ year over year / post closing ---------------- */

export function yearOverYearDoc(
  view: YearOverYearView,
  lang: HubLang,
  names: Map<string, string>,
): PrintDocument {
  return {
    title: pick(lang, 'مقارنة سنة بسنة', 'Year over year'),
    filters: filterLines(lang, [
      [
        'الفترة المختارة',
        'Selected period',
        `${view.current_period.from} - ${view.current_period.to}`,
      ],
      [
        'نفس الفترة السنة السابقة',
        'Same period last year',
        `${view.prior_period.from} - ${view.prior_period.to}`,
      ],
    ]),
    columns: [
      ...codeNameColumns(lang),
      { key: 'basis', label: pick(lang, 'الأساس', 'Basis') },
      {
        key: 'current',
        label: pick(lang, 'الفترة الحالية', 'Current'),
        type: 'money',
      },
      {
        key: 'prior',
        label: pick(lang, 'السنة السابقة', 'Prior year'),
        type: 'money',
      },
      { key: 'change', label: pick(lang, 'التغير', 'Change'), type: 'money' },
      {
        key: 'change_pct',
        label: pick(lang, 'التغير %', 'Change %'),
        type: 'percent',
      },
    ],
    rows: view.rows.map((r): Row => ({
      code: r.code,
      name: indentName(r.level, names.get(r.account_id) ?? r.name),
      basis:
        r.basis === 'period'
          ? pick(lang, 'حركة الفترة', 'Period movement')
          : pick(lang, 'الرصيد الختامي', 'Closing balance'),
      current: r.current,
      prior: r.prior,
      change: r.change,
      change_pct: r.change_pct,
    })),
    totals: {
      name: pick(lang, 'صافي النتيجة', 'Net result'),
      current: view.net_result.current,
      prior: view.net_result.prior,
      change: view.net_result.change,
      change_pct: view.net_result.change_pct,
    },
    totals_label: null,
    lang,
    orientation: 'landscape',
  };
}

export function postClosingDoc(
  view: PostClosingTrialBalanceView,
  lang: HubLang,
  names: Map<string, string>,
): PrintDocument {
  return {
    title: pick(lang, 'ميزان ما بعد الإقفال', 'Post-closing trial balance'),
    filters: filterLines(lang, [
      ['بتاريخ', 'As of', view.as_of],
      [
        'السنة المالية',
        'Fiscal year',
        view.fiscal_year === null ? null : String(view.fiscal_year),
      ],
      [
        'حالة الإقفال',
        'Year status',
        view.year_closed
          ? pick(lang, 'مقفلة', 'Closed')
          : pick(lang, 'غير مقفلة', 'Not closed'),
      ],
    ]),
    columns: [
      ...codeNameColumns(lang),
      { key: 'debit', label: pick(lang, 'مدين', 'Debit'), type: 'money' },
      { key: 'credit', label: pick(lang, 'دائن', 'Credit'), type: 'money' },
    ],
    rows: view.rows.map((r): Row => ({
      code: r.code,
      name: indentName(r.level, names.get(r.account_id) ?? r.name),
      debit: r.debit,
      credit: r.credit,
    })),
    totals: { debit: view.total_debit, credit: view.total_credit },
    totals_label: pick(lang, 'الإجمالي', 'Total'),
    note: view.is_balanced
      ? null
      : pick(
          lang,
          `الميزان غير متوازن بفرق ${view.difference}: السنة غير مقفلة (أرصدة الإيرادات والمصروفات ما زالت مفتوحة).`,
          `Out of balance by ${view.difference}: the year is not closed (income and expense accounts still carry balances).`,
        ),
    lang,
    orientation: 'portrait',
  };
}

/* ---------------------------------- tax -------------------------------- */

export function salesTaxRows(view: OutputTaxLedgerView): SalesTaxHubRow[] {
  const rows: SalesTaxHubRow[] = [];

  for (const doc of view.documents.items) {
    for (const line of doc.lines) {
      rows.push({
        document_type: doc.document_type,
        document_number: doc.document_number,
        document_date: doc.document_date,
        party_name: doc.party_name,
        tax_group_code: line.tax_group_code,
        treatment: line.tax_treatment,
        tax_rate: line.tax_rate,
        taxable_base: line.taxable_base,
        zero_rated_amount: line.zero_rated_amount,
        exempt_amount: line.exempt_amount,
        tax_amount: line.tax_amount,
        net_amount: line.net_amount,
      });
    }
  }

  return rows;
}

export function salesTaxDoc(
  view: OutputTaxLedgerView,
  rows: SalesTaxHubRow[],
  lang: HubLang,
): PrintDocument {
  return {
    title: pick(lang, 'ضريبة المبيعات', 'Sales tax'),
    description: pick(
      lang,
      'تقرير داخلي بكل مستند مبيعات ومردودات، مطابق مع حسابات ضريبة المخرجات في الدفتر.',
      'Internal report of every sales document and return, reconciled with the output VAT accounts.',
    ),
    filters: filterLines(lang, [
      ['من', 'From', view.from],
      ['إلى', 'To', view.to],
      ['المطابقة', 'Reconciliation', view.reconciliation.status],
    ]),
    columns: [
      {
        key: 'document_date',
        label: pick(lang, 'التاريخ', 'Date'),
        type: 'date',
      },
      {
        key: 'document_type',
        label: pick(lang, 'نوع المستند', 'Document type'),
      },
      {
        key: 'document_number',
        label: pick(lang, 'رقم المستند', 'Document no.'),
      },
      { key: 'party_name', label: pick(lang, 'الطرف', 'Party') },
      {
        key: 'tax_group_code',
        label: pick(lang, 'مجموعة الضريبة', 'Tax group'),
      },
      { key: 'treatment', label: pick(lang, 'المعالجة', 'Treatment') },
      { key: 'tax_rate', label: pick(lang, 'النسبة', 'Rate'), type: 'percent' },
      {
        key: 'taxable_base',
        label: pick(lang, 'الوعاء الخاضع', 'Taxable base'),
        type: 'money',
      },
      {
        key: 'zero_rated_amount',
        label: pick(lang, 'صفرية', 'Zero rated'),
        type: 'money',
      },
      {
        key: 'exempt_amount',
        label: pick(lang, 'معفاة', 'Exempt'),
        type: 'money',
      },
      { key: 'tax_amount', label: pick(lang, 'الضريبة', 'Tax'), type: 'money' },
    ],
    rows: rows.map((r): Row => ({ ...r })),
    totals: {
      taxable_base: view.totals.taxable_base,
      zero_rated_amount: view.totals.zero_rated_amount,
      exempt_amount: view.totals.exempt_amount,
      tax_amount: view.totals.tax_amount,
    },
    totals_label: pick(lang, 'الإجمالي', 'Total'),
    note: view.reconciliation.note,
    lang,
    orientation: 'landscape',
  };
}

export function declarationDoc(
  calculated: CalculatedReturn,
  period: { from: string; to: string; form: string },
  lang: HubLang,
): PrintDocument {
  const rows: Row[] = calculated.boxes.map((b): Row => ({
    box: b.key,
    label: b.label,
    value: b.value?.amount ?? null,
    tax: b.tax?.amount ?? null,
    source: b.value?.source ?? b.tax?.source ?? null,
  }));

  return {
    title: pick(lang, 'ملخص الإقرار الضريبي', 'Tax declaration summary'),
    description: pick(
      lang,
      'إقرار داخلي وليس تقديماً رسمياً.',
      'Internal return, not an official filing.',
    ),
    filters: filterLines(lang, [
      ['النموذج', 'Form', period.form],
      ['من', 'From', period.from],
      ['إلى', 'To', period.to],
      ['صافي المستحق', 'Net payable', calculated.net_payable],
    ]),
    columns: [
      { key: 'box', label: pick(lang, 'الخانة', 'Box') },
      { key: 'label', label: pick(lang, 'البند', 'Item') },
      { key: 'value', label: pick(lang, 'القيمة', 'Value'), type: 'money' },
      { key: 'tax', label: pick(lang, 'الضريبة', 'Tax'), type: 'money' },
      { key: 'source', label: pick(lang, 'المصدر', 'Source') },
    ],
    rows,
    note: calculated.complete
      ? null
      : pick(
          lang,
          'الإقرار غير مكتمل: توجد خانات تحتاج إدخالاً يدوياً.',
          'The return is incomplete: some boxes need manual input.',
        ),
    lang,
    orientation: 'portrait',
  };
}
