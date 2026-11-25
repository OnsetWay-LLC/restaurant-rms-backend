/*
 * B15 — printable Z report. A self-contained HTML page (RTL, Arabic labels,
 * inline CSS, no scripts) built from the frozen snapshot, so the printout is
 * always identical to the official Z report. Print it or "Save as PDF" from
 * the browser; no PDF library is part of the project.
 */

export interface ZReportPayload {
  kind?: string;
  shift_id?: string;
  branch_id?: string;
  terminal?: { terminal_code: string; name: string } | null;
  business_date?: string;
  opened_by?: string;
  opened_at?: string | null;
  closed_by?: string | null;
  closed_at?: string | null;
  cash_sessions?: {
    cash_session_id: string;
    cashier_user_id: string;
    status: string;
    opening_float: string;
    cash_in_total: string;
    cash_out_total: string;
    expected_amount: string;
    counted_amount: string | null;
    variance_amount: string | null;
    variance_status: string | null;
  }[];
  sales?: {
    orders_count?: number;
    by_payment_method?: {
      method: string;
      count: string;
      amount: string;
      tips: string;
    }[];
    refunds_by_method?: { method: string; count: string; amount: string }[];
    grand_total?: string;
    discounts_total?: string;
    voids_total?: string;
    tax_total?: string;
    orders_opened_this_shift?: number;
    collected_this_shift?: string;
    carried_over_orders?: { count: number; total: string };
    collected_from_previous_shifts?: string;
  };
}

export interface ZReportMeta {
  sequence_no: number;
  generated_at: Date | string;
}

const METHOD_LABELS: Record<string, string> = {
  cash: 'نقدي',
  card: 'بطاقة',
  wallet: 'محفظة',
  bank_transfer: 'حوالة بنكية',
  cheque: 'شيك',
  on_account: 'على الحساب',
  credit: 'رصيد العميل',
};

export function escapeHtml(value: unknown): string {
  const text =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : '';

  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function money(value: string | null | undefined): string {
  if (value === null || value === undefined) return '-';
  const n = Number(value);

  return Number.isFinite(n) ? n.toFixed(3) : escapeHtml(value);
}

function row(label: string, value: string): string {
  return `<tr><th>${escapeHtml(label)}</th><td>${value}</td></tr>`;
}

function dateText(value: Date | string | null | undefined): string {
  if (!value) return '-';

  return escapeHtml(
    value instanceof Date ? value.toISOString() : String(value),
  );
}

export function renderZReportHtml(
  payload: ZReportPayload,
  meta: ZReportMeta,
): string {
  const sales = payload.sales ?? {};
  const sessions = payload.cash_sessions ?? [];
  const methods = (sales.by_payment_method ?? [])
    .map(
      (m) =>
        `<tr><td>${escapeHtml(METHOD_LABELS[m.method] ?? m.method)}</td><td>${escapeHtml(m.count)}</td><td>${money(m.amount)}</td><td>${money(m.tips)}</td></tr>`,
    )
    .join('');
  const refunds = (sales.refunds_by_method ?? [])
    .map(
      (m) =>
        `<tr><td>${escapeHtml(METHOD_LABELS[m.method] ?? m.method)}</td><td>${escapeHtml(m.count)}</td><td>${money(m.amount)}</td></tr>`,
    )
    .join('');
  const cash = sessions
    .map(
      (s) =>
        `<tr><td>${escapeHtml(s.cashier_user_id)}</td><td>${money(s.opening_float)}</td><td>${money(s.cash_in_total)}</td><td>${money(s.cash_out_total)}</td><td>${money(s.expected_amount)}</td><td>${money(s.counted_amount)}</td><td>${money(s.variance_amount)}</td></tr>`,
    )
    .join('');
  const carried = sales.carried_over_orders;

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<title>تقرير Z رقم ${escapeHtml(meta.sequence_no)}</title>
<style>
  body { font-family: Tahoma, Arial, sans-serif; margin: 24px; color: #111; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 18px 0 6px; border-bottom: 1px solid #999; padding-bottom: 2px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { border: 1px solid #bbb; padding: 4px 8px; text-align: right; }
  th { background: #f2f2f2; font-weight: 600; }
  .meta th { width: 40%; }
  .foot { margin-top: 24px; font-size: 11px; color: #555; }
  @media print { body { margin: 8mm; } }
</style>
</head>
<body>
<h1>تقرير Z — رسمي</h1>
<table class="meta">
${row('رقم التقرير', escapeHtml(meta.sequence_no))}
${row('تاريخ العمل', escapeHtml(payload.business_date ?? '-'))}
${row('الجهاز', escapeHtml(payload.terminal ? `${payload.terminal.name} (${payload.terminal.terminal_code})` : '-'))}
${row('فتح الوردية', dateText(payload.opened_at))}
${row('إغلاق الوردية', dateText(payload.closed_at))}
${row('وقت إصدار التقرير', dateText(meta.generated_at))}
</table>
<h2>المبيعات</h2>
<table>
${row('عدد الطلبات المدفوعة', escapeHtml(sales.orders_count ?? 0))}
${row('إجمالي المبيعات', money(sales.grand_total))}
${row('الخصومات', money(sales.discounts_total))}
${row('الإلغاءات', money(sales.voids_total))}
${row('الضريبة', money(sales.tax_total))}
</table>
<h2>حركة الوردية</h2>
<table>
${row('طلبات فُتحت في هذه الوردية', escapeHtml(sales.orders_opened_this_shift ?? 0))}
${row('المحصّل في هذه الوردية', money(sales.collected_this_shift))}
${row('طلبات مرحّلة (مفتوحة عند الإغلاق)', escapeHtml(carried ? `${carried.count} / ${money(carried.total)}` : '0'))}
${row('محصّل من ورديات سابقة', money(sales.collected_from_previous_shifts))}
</table>
<h2>طرق الدفع</h2>
<table>
<tr><th>الطريقة</th><th>العدد</th><th>المبلغ</th><th>البقشيش</th></tr>
${methods || '<tr><td colspan="4">لا يوجد</td></tr>'}
</table>
<h2>المرتجعات</h2>
<table>
<tr><th>الطريقة</th><th>العدد</th><th>المبلغ</th></tr>
${refunds || '<tr><td colspan="3">لا يوجد</td></tr>'}
</table>
<h2>جلسات الصندوق</h2>
<table>
<tr><th>الكاشير</th><th>رصيد الافتتاح</th><th>إيداع</th><th>سحب</th><th>المتوقع</th><th>المعدود</th><th>الفرق</th></tr>
${cash || '<tr><td colspan="7">لا يوجد</td></tr>'}
</table>
<p class="foot">هذه النسخة مطبوعة من اللقطة الرسمية المجمّدة للتقرير ولا يمكن تعديلها.</p>
</body>
</html>`;
}
