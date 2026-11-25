import { Injectable } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import type {
  OutputFile,
  ResolvedSource,
} from '../../reports-registry/output/output.types';
import type { OutputFormat } from '../../reports-registry/output/output.types';
import { ReportOutputService } from '../../reports-registry/output/report-output.service';
import type {
  PrintCell,
  PrintDocument,
} from '../../reports-registry/print/report-print.types';
import type { ReturnBox } from '../tax-returns/tax-return.types';
import { TaxReturnsService } from '../tax-returns/tax-returns.service';
import type { TaxReturnDetail } from '../tax-returns/tax-returns.service';

import { TaxEngineRepository } from './tax-engine.repository';
import { TaxFilingService } from './tax-filing.service';

type Lang = 'ar' | 'en';

const SECTION_LABEL: Record<string, Record<Lang, string>> = {
  sales: { ar: 'المبيعات', en: 'Sales' },
  purchases: { ar: 'المشتريات والمستوردات', en: 'Purchases and imports' },
  totals: { ar: 'الملخص والمستحق', en: 'Summary and amount due' },
  adjustments: { ar: 'التسويات والأرصدة', en: 'Adjustments and balances' },
};

const SOURCE_LABEL: Record<string, Record<Lang, string>> = {
  ledger: { ar: 'دفتر الأستاذ', en: 'Ledger' },
  documents: { ar: 'المستندات', en: 'Documents' },
  prior_return: { ar: 'الإقرار السابق', en: 'Previous return' },
  manual: { ar: 'مدخل يدوياً', en: 'Typed in' },
  defaulted: { ar: 'صفر افتراضي', en: 'Default zero' },
  formula: { ar: 'معادلة', en: 'Formula' },
  needs_input: { ar: 'ينتظر إدخالاً', en: 'Needs input' },
};

const VERIFY_LABEL: Record<string, Record<Lang, string>> = {
  official_text: { ar: 'نص رسمي', en: 'Official text' },
  sample_return: { ar: 'حسب نموذج مرجعي', en: 'Per sample return' },
  user: { ar: 'من إعداد المستخدم', en: 'User defined' },
};

interface LabelledBox extends ReturnBox {
  label_ar?: string;
  label_en?: string;
  official_no?: string | null;
  verification?: string;
}

const num = (value: string | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

/*
 * The tax return as a letterhead document (PDF / Excel / Word / CSV /
 * print preview) through the N3 output service. Internal return: the
 * document says so; it is not an official filing.
 */
@Injectable()
export class TaxReturnOutputService {
  constructor(
    private readonly returns: TaxReturnsService,
    private readonly filing: TaxFilingService,
    private readonly output: ReportOutputService,
    private readonly engineRepo: TaxEngineRepository,
  ) {}

  async render(
    id: string,
    format: OutputFormat,
    options: {
      lang: Lang;
      orientation?: 'portrait' | 'landscape';
      detail: 'form' | 'full';
      autoprint?: boolean;
      allowHtmlFallback?: boolean;
    },
    user: AuthenticatedUserContext,
  ): Promise<OutputFile> {
    const detail = await this.returns.get(id, user);
    const source = await this.source(detail, options, user);
    const file = await this.output.render(source, format, user, {
      autoprint: options.autoprint,
      allowHtmlFallback: options.allowHtmlFallback,
    });

    await this.engineRepo.transaction((trx) =>
      this.engineRepo.addEvent(trx, id, 'exported', user.claims.sub, {
        format: file.format,
        export_id: file.id,
        sha256: file.sha256,
      }),
    );

    return file;
  }

  async source(
    detail: TaxReturnDetail,
    options: {
      lang: Lang;
      orientation?: 'portrait' | 'landscape';
      detail: 'form' | 'full';
    },
    user: AuthenticatedUserContext,
  ): Promise<ResolvedSource> {
    const lang = options.lang;
    const t = (ar: string, en: string): string => (lang === 'ar' ? ar : en);
    const row = detail.return;
    const computed = detail.computed;
    const tpl = detail.template;
    const money = (v: string | null | undefined): number | null => num(v);

    const rows: Record<string, PrintCell>[] = [];
    let section = '';

    for (const raw of computed.boxes) {
      const box = raw as LabelledBox;

      if (box.section && box.section !== section) {
        section = box.section;
        rows.push({
          no: '',
          label: SECTION_LABEL[section]?.[lang] ?? section,
          value: null,
          tax: null,
          source: '',
        });
      }

      const label = (lang === 'ar' ? box.label_ar : box.label_en) ?? box.label;
      const sources = [box.value?.source, box.tax?.source]
        .filter(
          (s, i, all): s is NonNullable<typeof s> =>
            s !== undefined && all.indexOf(s) === i,
        )
        .map((s) => SOURCE_LABEL[s]?.[lang] ?? s);
      const verify = box.verification
        ? VERIFY_LABEL[box.verification]?.[lang]
        : null;

      rows.push({
        no: box.official_no ?? box.key,
        label: box.memo ? `   ${t('منها: ', 'of which: ')}${label}` : label,
        value: money(box.value?.amount),
        tax: money(box.tax?.amount),
        source: [sources.join(' / '), verify].filter(Boolean).join(' · '),
      });
    }

    const filters = [
      {
        label: t('النموذج', 'Form'),
        value: `${tpl.official_form_code ?? tpl.code} — ${lang === 'ar' ? tpl.name_ar : tpl.name_en}`,
      },
      {
        label: t('إصدار النموذج', 'Template version'),
        value: `${tpl.code} v${tpl.version}`,
      },
      {
        label: t('الفترة', 'Period'),
        value: `${row?.period_from ?? ''} → ${row?.period_to ?? ''}`,
      },
      { label: t('تاريخ الاستحقاق', 'Due date'), value: detail.due_date },
      {
        label: t('الحالة', 'Status'),
        value: row
          ? `${row.status}${row.return_type === 'amended' ? t(' (معدّل)', ' (amended)') : ''}`
          : t('معاينة', 'Preview'),
      },
      ...(row?.filing_reference
        ? [
            {
              label: t('رقم التقديم', 'Filing reference'),
              value: row.filing_reference,
            },
          ]
        : []),
      ...(detail.payment
        ? [
            {
              label: t('السداد', 'Payment'),
              value: `${detail.payment.state} (${detail.payment.paid_amount} / ${detail.payment.net_payable})`,
            },
          ]
        : []),
    ];

    const netPayable = Number(computed.net_payable);
    const doc: PrintDocument = {
      title: `${tpl.official_form_code ?? tpl.code} — ${lang === 'ar' ? tpl.name_ar : tpl.name_en}`,
      description: t(
        'إقرار داخلي: ليس تقديماً رسمياً لدى الجهة الضريبية. قارن الخانات بنموذج البوابة قبل التقديم.',
        'Internal return: not an official filing. Compare the boxes with the portal form before filing.',
      ),
      filters,
      columns: [
        { key: 'no', label: t('الخانة', 'Box'), type: 'text' },
        { key: 'label', label: t('البيان', 'Description'), type: 'text' },
        { key: 'value', label: t('القيمة', 'Value'), type: 'money' },
        { key: 'tax', label: t('الضريبة', 'Tax'), type: 'money' },
        { key: 'source', label: t('المصدر', 'Source'), type: 'text' },
      ],
      rows,
      totals: { tax: netPayable },
      totals_label:
        netPayable >= 0
          ? t('صافي الضريبة المستحقة', 'Net tax payable')
          : t('صافي الضريبة المستردة', 'Net tax refundable'),
      note: [
        row?.snapshot_hash
          ? `${t('بصمة الإقرار المعتمد', 'Approved snapshot hash')}: ${row.snapshot_hash}`
          : t(
              'مسودة: الأرقام تتغير مع الدفاتر',
              'Draft: figures follow the books',
            ),
        t(
          'إقرار داخلي وليس تقديماً رسمياً.',
          'Internal return, not an official filing.',
        ),
      ].join('\n'),
      lang,
      orientation: options.orientation ?? 'landscape',
    };

    const extra: PrintDocument[] = [];

    if (options.detail === 'full') {
      if (computed.warnings.length > 0) {
        extra.push({
          title: t('التنبيهات', 'Warnings'),
          columns: [
            { key: 'code', label: t('الرمز', 'Code'), type: 'text' },
            { key: 'message', label: t('الرسالة', 'Message'), type: 'text' },
          ],
          rows: computed.warnings.map((w) => ({
            code: w.code,
            message: w.message,
          })),
          lang,
          orientation: 'landscape',
        });
      }

      const rated = computed.boxes.filter((b) => (b.rates?.length ?? 0) > 0);

      if (rated.length > 0) {
        extra.push({
          title: t('المبيعات حسب النسبة', 'Sales by rate'),
          columns: [
            { key: 'box', label: t('الخانة', 'Box'), type: 'text' },
            { key: 'rate', label: t('النسبة %', 'Rate %'), type: 'number' },
            { key: 'value', label: t('القيمة', 'Value'), type: 'money' },
            { key: 'tax', label: t('الضريبة', 'Tax'), type: 'money' },
          ],
          rows: rated.flatMap((b) =>
            (b.rates ?? []).map((r) => ({
              box: b.key,
              rate: Number(r.rate),
              value: Number(r.value),
              tax: Number(r.tax),
            })),
          ),
          lang,
          orientation: 'portrait',
        });
      }

      const rec = await this.filing.reconciliation(
        {
          form: tpl.code,
          from: row?.period_from ?? '',
          to: row?.period_to ?? '',
          book_branch_id: row?.book_branch_id,
          branch_id: row?.branch_id ?? undefined,
        },
        user,
      );

      extra.push({
        title: t('التسوية مع دفتر الأستاذ', 'Reconciliation with the ledger'),
        columns: [
          { key: 'item', label: t('البند', 'Item'), type: 'text' },
          { key: 'ledger', label: t('دفتر الأستاذ', 'Ledger'), type: 'money' },
          { key: 'ret', label: t('الإقرار', 'Return'), type: 'money' },
          { key: 'diff', label: t('الفرق', 'Difference'), type: 'money' },
          { key: 'status', label: t('الحالة', 'Status'), type: 'text' },
        ],
        rows: rec.rows.map((r) => ({
          item: lang === 'ar' ? r.label_ar : r.label_en,
          ledger: Number(r.ledger),
          ret: Number(r.return),
          diff: Number(r.difference),
          status:
            r.status === 'matched'
              ? t('مطابق', 'Matched')
              : t('فرق', 'Differs'),
        })),
        lang,
        orientation: 'portrait',
      });
    }

    return {
      doc,
      extra,
      kind: 'adhoc',
      reportCode: `tax.return.${tpl.code}`,
      branchId: row?.branch_id ?? row?.book_branch_id ?? null,
      params: {
        return_id: row?.id ?? null,
        template: `${tpl.code} v${tpl.version}`,
        period: filters[2].value,
      },
      runId: null,
    };
  }
}
