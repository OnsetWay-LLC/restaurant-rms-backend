import type {
  PrintCell,
  PrintColumn,
  PrintColumnType,
  PrintDocument,
  PrintFilterLine,
} from '../print/report-print.types';

/*
 * T1_REPORTS_IO: turns the JSON answer of any report endpoint into printable
 * tables, so every report of the catalog can be written as PDF / Word /
 * Excel / CSV / HTML even when its endpoint only returns JSON.
 *
 * Shapes understood:
 *  1. the hub shape { columns: [{key,label,label_en,type}], rows: [...], totals, filters }
 *     (used by the inventory report hub): labels, types and totals as given;
 *  2. a bare array of objects;
 *  3. an object holding one or more arrays of objects (rows / items / data /
 *     lines / entries ...): the largest (or the preferred name) is the main
 *     table, the other arrays become extra sheets (Excel) and the scalar
 *     properties (also those of nested objects such as `summary`, `totals`)
 *     become the filter / summary lines;
 *  4. an object without arrays: a field / value table.
 * Nested objects are flattened with dotted keys (two levels), arrays of
 * scalars are joined, ids that are only UUIDs are hidden when the row has a
 * readable column.
 */

export type JsonLang = 'ar' | 'en';

export interface JsonTableResult {
  doc: PrintDocument;
  extra: PrintDocument[];
}

export interface JsonTableOptions {
  title: string;
  description?: string | null;
  lang: JsonLang;
  orientation?: 'portrait' | 'landscape';
  maxRows?: number;
}

type Obj = Record<string, unknown>;

const MAX_ROWS_DEFAULT = 20000;
const MAX_COLUMNS = 30;
const SAMPLE_ROWS = 200;
const PREFERRED = [
  'rows',
  'items',
  'data',
  'lines',
  'entries',
  'results',
  'records',
  'list',
  'accounts',
  'customers',
  'suppliers',
  'invoices',
  'orders',
];
const SKIP_SUMMARY = new Set([
  'meta',
  'pagination',
  'links',
  'page',
  'limit',
  'total_pages',
  'columns',
  'filters',
  'row_count',
  'generated_at',
  'slug',
  'title',
  'title_ar',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const NUMERIC = /^-?\d+(\.\d+)?$/;
const MONEY_KEY =
  /(amount|total|price|cost|balance|debit|credit|net|tax|vat|value|revenue|sales|fee|commission|discount|paid|due|salary|wage|profit|margin)/i;

const LABELS: Record<string, [string, string]> = {
  id: ['المعرّف', 'ID'],
  code: ['الرمز', 'Code'],
  name: ['الاسم', 'Name'],
  name_ar: ['الاسم بالعربي', 'Name (Arabic)'],
  name_en: ['الاسم بالإنجليزي', 'Name (English)'],
  title: ['العنوان', 'Title'],
  description: ['الوصف', 'Description'],
  status: ['الحالة', 'Status'],
  type: ['النوع', 'Type'],
  date: ['التاريخ', 'Date'],
  from: ['من تاريخ', 'From'],
  to: ['إلى تاريخ', 'To'],
  as_of: ['بتاريخ', 'As of'],
  created_at: ['تاريخ الإنشاء', 'Created at'],
  updated_at: ['تاريخ التحديث', 'Updated at'],
  branch_id: ['الفرع', 'Branch'],
  branch_name: ['اسم الفرع', 'Branch name'],
  branch: ['الفرع', 'Branch'],
  customer_id: ['الزبون', 'Customer'],
  customer_name: ['اسم الزبون', 'Customer name'],
  customer: ['الزبون', 'Customer'],
  supplier_id: ['المورد', 'Supplier'],
  supplier_name: ['اسم المورد', 'Supplier name'],
  supplier: ['المورد', 'Supplier'],
  item_id: ['الصنف', 'Item'],
  item_name: ['اسم الصنف', 'Item name'],
  item: ['الصنف', 'Item'],
  sku: ['الرمز', 'SKU'],
  uom: ['الوحدة', 'Unit'],
  qty: ['الكمية', 'Quantity'],
  quantity: ['الكمية', 'Quantity'],
  qty_in: ['الوارد', 'In'],
  qty_out: ['الصادر', 'Out'],
  price: ['السعر', 'Price'],
  unit_price: ['سعر الوحدة', 'Unit price'],
  unit_cost: ['تكلفة الوحدة', 'Unit cost'],
  cost: ['التكلفة', 'Cost'],
  total: ['الإجمالي', 'Total'],
  totals: ['الإجماليات', 'Totals'],
  subtotal: ['المجموع الفرعي', 'Subtotal'],
  amount: ['المبلغ', 'Amount'],
  balance: ['الرصيد', 'Balance'],
  debit: ['مدين', 'Debit'],
  credit: ['دائن', 'Credit'],
  opening: ['افتتاحي', 'Opening'],
  closing: ['ختامي', 'Closing'],
  net: ['الصافي', 'Net'],
  net_amount: ['الصافي', 'Net amount'],
  gross: ['الإجمالي', 'Gross'],
  tax: ['الضريبة', 'Tax'],
  tax_amount: ['مبلغ الضريبة', 'Tax amount'],
  tax_rate: ['نسبة الضريبة', 'Tax rate'],
  discount: ['الخصم', 'Discount'],
  currency: ['العملة', 'Currency'],
  currency_code: ['العملة', 'Currency'],
  count: ['العدد', 'Count'],
  percent: ['النسبة', 'Percent'],
  pct: ['النسبة', 'Percent'],
  rate: ['النسبة', 'Rate'],
  number: ['الرقم', 'Number'],
  doc_number: ['رقم المستند', 'Document no.'],
  invoice_number: ['رقم الفاتورة', 'Invoice no.'],
  order_number: ['رقم الطلب', 'Order no.'],
  reference: ['المرجع', 'Reference'],
  notes: ['ملاحظات', 'Notes'],
  note: ['ملاحظة', 'Note'],
  reason: ['السبب', 'Reason'],
  warehouse: ['المستودع', 'Warehouse'],
  warehouse_id: ['المستودع', 'Warehouse'],
  account_code: ['رمز الحساب', 'Account code'],
  account_name: ['اسم الحساب', 'Account name'],
  employee_name: ['اسم الموظف', 'Employee name'],
  channel: ['القناة', 'Channel'],
  payment_method: ['طريقة الدفع', 'Payment method'],
  days: ['الأيام', 'Days'],
  days_overdue: ['أيام التأخير', 'Days overdue'],
  rating: ['التقييم', 'Rating'],
  points: ['النقاط', 'Points'],
  tier: ['المستوى', 'Tier'],
  field: ['الحقل', 'Field'],
  value: ['القيمة', 'Value'],
};

function plainText(value: unknown): string {
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
    ? String(value)
    : '';
}

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

/* "branch_id" -> "Branch id", "netAmount" -> "Net amount" */
export function humanize(key: string): string {
  const spaced = key
    .replace(/\./g, ' / ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();

  return spaced === '' ? key : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function labelFor(key: string, lang: JsonLang): string {
  const last = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  const hit = LABELS[key] ?? LABELS[last];

  if (hit) {
    return key.includes('.') && !LABELS[key]
      ? `${humanize(key.slice(0, key.lastIndexOf('.')))} / ${hit[lang === 'ar' ? 0 : 1]}`
      : hit[lang === 'ar' ? 0 : 1];
  }

  return humanize(key);
}

function yesNo(value: boolean, lang: JsonLang): string {
  return lang === 'ar' ? (value ? 'نعم' : 'لا') : value ? 'Yes' : 'No';
}

function nameOf(value: Obj): string | null {
  for (const key of [
    'name',
    'name_ar',
    'title',
    'code',
    'label',
    'number',
    'id',
  ]) {
    const v = value[key];

    if (typeof v === 'string' && v !== '') return v;
    if (typeof v === 'number') return v.toString();
  }

  return null;
}

/* a nested value as flat cells: key -> scalar */
function flattenInto(
  out: Record<string, PrintCell>,
  prefix: string,
  value: unknown,
  depth: number,
  lang: JsonLang,
): void {
  if (isScalar(value)) {
    out[prefix] = typeof value === 'boolean' ? yesNo(value, lang) : value;

    return;
  }

  if (Array.isArray(value)) {
    out[prefix] = value
      .map((v) =>
        isScalar(v)
          ? String(v ?? '')
          : isObj(v)
            ? (nameOf(v) ?? JSON.stringify(v))
            : JSON.stringify(v),
      )
      .join(', ')
      .slice(0, 500);

    return;
  }

  if (isObj(value)) {
    if (depth >= 2) {
      out[prefix] = JSON.stringify(value).slice(0, 500);

      return;
    }

    for (const [k, v] of Object.entries(value)) {
      flattenInto(out, `${prefix}.${k}`, v, depth + 1, lang);
    }
  }
}

function flattenRow(row: unknown, lang: JsonLang): Record<string, PrintCell> {
  const out: Record<string, PrintCell> = {};

  if (isObj(row)) {
    for (const [k, v] of Object.entries(row)) {
      flattenInto(out, k, v, 1, lang);
    }
  } else if (Array.isArray(row)) {
    row.forEach((v, i) => flattenInto(out, `c${String(i + 1)}`, v, 1, lang));
  } else {
    out.value = isScalar(row)
      ? typeof row === 'boolean'
        ? yesNo(row, lang)
        : row
      : '';
  }

  return out;
}

function typeOf(key: string, samples: PrintCell[]): PrintColumnType {
  const filled = samples.filter(
    (s) => s !== null && s !== undefined && s !== '',
  );

  if (filled.length === 0) return 'text';

  const last = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;

  if (filled.every((s) => typeof s === 'string' && ISO_DATE.test(s)))
    return 'date';
  if (filled.every((s) => typeof s === 'string' && ISO_DATETIME.test(s)))
    return 'datetime';

  const numeric = filled.every(
    (s) => typeof s === 'number' || (typeof s === 'string' && NUMERIC.test(s)),
  );

  if (!numeric) return 'text';
  if (
    /(pct|percent|rate)$/i.test(last) &&
    filled.every((s) => Math.abs(Number(s)) <= 100)
  )
    return 'percent';
  if (MONEY_KEY.test(last)) return 'money';
  if (
    filled.every(
      (s) =>
        Number.isInteger(Number(s)) &&
        !(typeof s === 'string' && s.includes('.')),
    )
  )
    return 'integer';

  return 'number';
}

function columnsFor(
  rows: Record<string, PrintCell>[],
  lang: JsonLang,
): PrintColumn[] {
  const order: string[] = [];
  const seen = new Set<string>();

  for (const row of rows.slice(0, SAMPLE_ROWS)) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        order.push(key);
      }
    }
  }

  /* hide raw id columns (only UUIDs) when something readable exists */
  const isIdOnly = (key: string): boolean => {
    const values = rows
      .slice(0, SAMPLE_ROWS)
      .map((r) => r[key])
      .filter((v) => v !== null && v !== undefined && v !== '');

    return (
      values.length > 0 &&
      values.every((v) => typeof v === 'string' && UUID.test(v))
    );
  };
  const readable = order.filter((k) => !isIdOnly(k));
  const keys = (readable.length > 0 ? readable : order).slice(0, MAX_COLUMNS);

  return keys.map((key) => ({
    key,
    label: labelFor(key, lang),
    type: typeOf(
      key,
      rows.slice(0, SAMPLE_ROWS).map((r) => r[key]),
    ),
  }));
}

function tableDoc(
  rows: Obj[] | unknown[],
  opts: JsonTableOptions,
  title: string,
  filters: PrintFilterLine[],
  totals: Record<string, PrintCell> | null,
): PrintDocument {
  const flat = rows
    .slice(0, opts.maxRows ?? MAX_ROWS_DEFAULT)
    .map((r) => flattenRow(r, opts.lang));
  const columns = columnsFor(flat, opts.lang);
  const truncated = rows.length > (opts.maxRows ?? MAX_ROWS_DEFAULT);
  const note = truncated
    ? opts.lang === 'ar'
      ? 'النتيجة مقتطعة عند الحد الأقصى للصفوف.'
      : 'Result truncated at the row limit.'
    : null;

  return {
    title,
    description: opts.description ?? null,
    filters,
    columns:
      columns.length > 0
        ? columns
        : [{ key: 'value', label: labelFor('value', opts.lang), type: 'text' }],
    rows: flat,
    totals: totals && Object.keys(totals).length > 0 ? totals : null,
    note,
    lang: opts.lang,
    orientation:
      opts.orientation ?? (columns.length > 6 ? 'landscape' : 'portrait'),
  };
}

/* the key of the main array of an object answer, or null */
export function mainArrayKey(body: unknown): string | null {
  if (!isObj(body)) return null;

  const arrays = Object.entries(body).filter(
    ([, v]) =>
      Array.isArray(v) &&
      v.length > 0 &&
      v.every((x) => isObj(x) || isScalar(x) || Array.isArray(x)),
  );

  if (arrays.length === 0) {
    const empty = Object.entries(body).filter(([, v]) => Array.isArray(v));
    const named = empty.find(([k]) => PREFERRED.includes(k));

    return named ? named[0] : empty.length > 0 ? empty[0][0] : null;
  }

  const preferred = arrays.find(([k]) => PREFERRED.includes(k));

  if (preferred) return preferred[0];

  return arrays.reduce((best, cur) =>
    (cur[1] as unknown[]).length > (best[1] as unknown[]).length ? cur : best,
  )[0];
}

/* page / total_pages of a paged answer ({data, meta:{page,total_pages}} or {pagination:{...}}) */
export function pageInfo(
  body: unknown,
): { page: number; totalPages: number } | null {
  if (!isObj(body)) return null;

  const holders: unknown[] = [body.meta, body.pagination, body];

  for (const h of holders) {
    if (isObj(h)) {
      const page = Number(h.page ?? h.current_page ?? 1);
      const total = Number(h.total_pages ?? h.totalPages ?? h.last_page ?? 0);

      if (Number.isFinite(total) && total > 1) {
        return {
          page: Number.isFinite(page) && page >= 1 ? page : 1,
          totalPages: Math.trunc(total),
        };
      }
    }
  }

  return null;
}

function scalarLines(
  obj: Obj,
  skip: string | null,
  lang: JsonLang,
  prefix = '',
  depth = 0,
): PrintFilterLine[] {
  const lines: PrintFilterLine[] = [];

  for (const [k, v] of Object.entries(obj)) {
    if (k === skip || SKIP_SUMMARY.has(k) || (depth === 0 && Array.isArray(v)))
      continue;

    const key = prefix === '' ? k : `${prefix}.${k}`;

    if (isScalar(v)) {
      if (v !== null && v !== '')
        lines.push({
          label: labelFor(key, lang),
          value: typeof v === 'boolean' ? yesNo(v, lang) : String(v),
        });
    } else if (isObj(v) && depth < 1) {
      lines.push(...scalarLines(v, null, lang, key, depth + 1));
    }
  }

  return lines.slice(0, 40);
}

/* the hub shape: { columns:[{key,label,label_en,type}], rows } */
function isHubShape(
  body: unknown,
): body is Obj & { columns: Obj[]; rows: Obj[] } {
  return (
    isObj(body) &&
    Array.isArray(body.columns) &&
    body.columns.length > 0 &&
    body.columns.every((c) => isObj(c) && typeof c.key === 'string') &&
    Array.isArray(body.rows)
  );
}

const COLUMN_TYPES: readonly string[] = [
  'text',
  'integer',
  'number',
  'money',
  'percent',
  'date',
  'datetime',
];

function hubDoc(
  body: Obj & { columns: Obj[]; rows: Obj[] },
  opts: JsonTableOptions,
): PrintDocument {
  const columns: PrintColumn[] = body.columns.map((c) => {
    const key = String(c.key);
    const ar = typeof c.label === 'string' ? c.label : labelFor(key, 'ar');
    const en =
      typeof c.label_en === 'string'
        ? c.label_en
        : typeof c.label === 'string'
          ? c.label
          : labelFor(key, 'en');
    const type =
      typeof c.type === 'string' && COLUMN_TYPES.includes(c.type)
        ? (c.type as PrintColumnType)
        : 'text';

    return { key, label: opts.lang === 'ar' ? ar : en, type };
  });
  const rows = body.rows.slice(0, opts.maxRows ?? MAX_ROWS_DEFAULT).map((r) => {
    const out: Record<string, PrintCell> = {};

    for (const c of columns) {
      const v = r[c.key];

      out[c.key] = isScalar(v)
        ? typeof v === 'boolean'
          ? yesNo(v, opts.lang)
          : v
        : v === undefined
          ? null
          : JSON.stringify(v);
    }

    return out;
  });
  const filters: PrintFilterLine[] = Array.isArray(body.filters)
    ? body.filters
        .filter(isObj)
        .map((f) => ({
          label:
            opts.lang === 'ar'
              ? plainText(f.label)
              : plainText(f.label_en ?? f.label),
          value: plainText(f.value),
        }))
        .filter((f) => f.label !== '')
    : [];
  const totals: Record<string, PrintCell> | null = isObj(body.totals)
    ? Object.fromEntries(
        Object.entries(body.totals)
          .filter(([, v]) => isScalar(v))
          .map(([k, v]) => [k, v as PrintCell]),
      )
    : null;

  return {
    title: opts.title,
    description: opts.description ?? null,
    filters,
    columns,
    rows,
    totals: totals && Object.keys(totals).length > 0 ? totals : null,
    totals_label: opts.lang === 'ar' ? 'الإجمالي' : 'Total',
    lang: opts.lang,
    orientation:
      opts.orientation ?? (columns.length > 6 ? 'landscape' : 'portrait'),
  };
}

export function jsonToTables(
  body: unknown,
  opts: JsonTableOptions,
): JsonTableResult {
  if (isHubShape(body)) {
    return { doc: hubDoc(body, opts), extra: [] };
  }

  if (Array.isArray(body)) {
    return { doc: tableDoc(body, opts, opts.title, [], null), extra: [] };
  }

  if (!isObj(body)) {
    const value: PrintCell = isScalar(body) ? body : '';

    return {
      doc: tableDoc([{ value }], opts, opts.title, [], null),
      extra: [],
    };
  }

  const key = mainArrayKey(body);

  if (key === null) {
    /* a single record: field / value table (nested objects flattened) */
    const flat: Record<string, PrintCell> = {};

    flattenInto(flat, '', body, 0, opts.lang);

    const rows = Object.entries(flat)
      .filter(([k]) => k !== '' && !SKIP_SUMMARY.has(k.replace(/^\./, '')))
      .map(([k, v]) => ({
        field: labelFor(k.replace(/^\./, ''), opts.lang),
        value: v,
      }));

    return {
      doc: {
        title: opts.title,
        description: opts.description ?? null,
        filters: [],
        columns: [
          { key: 'field', label: labelFor('field', opts.lang), type: 'text' },
          { key: 'value', label: labelFor('value', opts.lang), type: 'text' },
        ],
        rows,
        lang: opts.lang,
        orientation: 'portrait',
      },
      extra: [],
    };
  }

  const main = body[key] as unknown[];
  const filters = scalarLines(body, key, opts.lang);
  const totalsRaw = isObj(body.totals)
    ? body.totals
    : isObj(body.total)
      ? body.total
      : null;
  const totals: Record<string, PrintCell> | null = totalsRaw
    ? Object.fromEntries(
        Object.entries(totalsRaw)
          .filter(([, v]) => isScalar(v))
          .map(([k, v]) => [k, v as PrintCell]),
      )
    : null;
  const doc = tableDoc(main, opts, opts.title, filters, totals);
  const others = Object.entries(body).filter(
    ([k, v]) =>
      k !== key && Array.isArray(v) && v.length > 0 && !SKIP_SUMMARY.has(k),
  );
  const extra = others.map(([k, v]) =>
    tableDoc(
      v as unknown[],
      { ...opts, description: null },
      humanize(k),
      [],
      null,
    ),
  );

  if (extra.length > 0) {
    const names = extra.map((e) => e.title).join(', ');
    const note =
      opts.lang === 'ar'
        ? `أقسام أخرى في ملف إكسل: ${names}`
        : `Other sections (Excel only): ${names}`;

    doc.note = doc.note ? `${doc.note} ${note}` : note;
  }

  return { doc, extra };
}
