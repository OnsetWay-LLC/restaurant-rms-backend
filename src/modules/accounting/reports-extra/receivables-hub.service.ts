import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CustomReportsService } from '../../reports-registry/output/custom-reports.service';
import type { CustomCatalogItem } from '../../reports-registry/output/custom-reports.service';
import { ReportOutputService } from '../../reports-registry/output/report-output.service';
import type {
  OutputFile,
  OutputFormat,
  ResolvedSource,
} from '../../reports-registry/output/output.types';
import { OUTPUT_FORMATS } from '../../reports-registry/output/output.types';
import type { PrintDocument } from '../../reports-registry/print/report-print.types';

/* the URL slug of each receivables report and the catalog code behind it */
export const RECEIVABLES_REPORTS: Record<string, string> = {
  'customer-balances': 'sal.rv_customer_balances',
  aging: 'sal.rv_receivables_aging',
  'open-invoices': 'sal.rv_open_invoices',
  'receipt-vouchers': 'sal.rv_receipt_vouchers',
  'customer-cards': 'sal.rv_customer_cards',
  'cheque-portfolio': 'sal.rv_cheque_portfolio',
  'dormant-customers': 'sal.rv_dormant_customers',
};

export type RawQuery = Record<string, string | string[] | undefined>;

const RESERVED = new Set([
  'format',
  'lang',
  'orientation',
  'autoprint',
  'allow_html_fallback',
]);

function first(value: string | string[] | undefined): string | undefined {
  const single = Array.isArray(value) ? value[0] : value;

  return single === undefined || single === '' ? undefined : single;
}

export interface ReceivablesListItem {
  slug: string;
  catalog: CustomCatalogItem | null;
  json_route: string;
  export_route: string;
}

export interface ReceivablesRun {
  slug: string;
  code: string;
  doc: PrintDocument;
  branchId: string | null;
  params: Record<string, unknown>;
}

/*
 * R2_REPORT_COVERAGE: the receivables reports are catalog definitions over
 * the rpt_v_* views (seed 092). This service runs a definition for the
 * caller (their permission, their branch scope) and writes it in any N3
 * format; the report catalog and POST /reports/output/report/:code reach
 * the same definitions.
 */
@Injectable()
export class ReceivablesHubService {
  constructor(
    private readonly custom: CustomReportsService,
    private readonly output: ReportOutputService,
  ) {}

  async list(user: AuthenticatedUserContext): Promise<ReceivablesListItem[]> {
    const items: ReceivablesListItem[] = [];

    for (const [slug, code] of Object.entries(RECEIVABLES_REPORTS)) {
      const row = await this.custom.find(code);

      if (!row || this.custom.scopeOf(user, row) === null) continue;

      items.push({
        slug,
        catalog: this.custom.toCatalogItem(row),
        json_route: `/sales/report-hub/${slug}`,
        export_route: `/sales/report-hub/${slug}/export`,
      });
    }

    return items;
  }

  async run(
    slug: string,
    raw: RawQuery,
    user: AuthenticatedUserContext,
  ): Promise<ReceivablesRun> {
    const code = RECEIVABLES_REPORTS[slug];

    if (!code) {
      throw new NotFoundException({
        code: 'REPORT_NOT_FOUND',
        message: `There is no receivables report '${slug}'.`,
      });
    }

    const row = await this.custom.find(code);

    if (!row) {
      throw new NotFoundException({
        code: 'REPORT_NOT_FOUND',
        message: `The definition '${code}' is not in the catalog (run seed 092).`,
      });
    }

    const params: Record<string, unknown> = {};

    for (const [name, value] of Object.entries(raw)) {
      const single = first(value);

      if (!RESERVED.has(name) && single !== undefined) params[name] = single;
    }

    const lang = first(raw.lang) === 'en' ? 'en' : 'ar';
    const orientationRaw = first(raw.orientation);
    const orientation =
      orientationRaw === 'portrait' || orientationRaw === 'landscape'
        ? orientationRaw
        : undefined;
    const { doc, branchId } = await this.custom.runDocument(
      row,
      params,
      lang,
      orientation,
      user,
    );

    return { slug, code, doc, branchId, params };
  }

  parseFormat(raw: RawQuery): OutputFormat {
    const value = first(raw.format) ?? 'xlsx';

    if (!(OUTPUT_FORMATS as readonly string[]).includes(value)) {
      throw new BadRequestException({
        code: 'INVALID_FORMAT',
        message: `format must be one of: ${OUTPUT_FORMATS.join(', ')}.`,
      });
    }

    return value as OutputFormat;
  }

  render(
    run: ReceivablesRun,
    format: OutputFormat,
    raw: RawQuery,
    user: AuthenticatedUserContext,
  ): Promise<OutputFile> {
    const source: ResolvedSource = {
      doc: run.doc,
      extra: [],
      kind: 'report_run',
      reportCode: run.code,
      branchId: run.branchId,
      params: run.params,
      runId: null,
    };
    const flag = (name: string): boolean =>
      first(raw[name]) === 'true' || first(raw[name]) === '1';

    return this.output.render(source, format, user, {
      autoprint: flag('autoprint'),
      allowHtmlFallback: flag('allow_html_fallback'),
    });
  }
}
