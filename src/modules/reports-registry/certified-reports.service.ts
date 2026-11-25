import { randomBytes } from 'node:crypto';

import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { DatabaseService } from '../../database/database.service';
import { AuditLogService } from '../system-tools/audit/audit-log.service';

const APP = 'app';
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const CODE_LEN = 16;
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* exports (system-tools keys) that can carry the certification stamp */
export const CERTIFIABLE_REPORTS = [
  'trial-balance',
  'income-statement',
  'balance-sheet',
  'cash-flow',
  'equity-changes',
] as const;

export const CERTIFIED_REPORT_CATALOG = CERTIFIABLE_REPORTS.map((key) => ({
  key,
  export_url: `/api/v1/exports/${key}?certify=true`,
}));

export interface ReportTemplateRow {
  id: number;
  org_name: string | null;
  org_name_ar: string | null;
  legal_name: string | null;
  tax_number: string | null;
  address: string | null;
  phone: string | null;
  header_note: string | null;
  footer_text: string | null;
  certification_phrase: string;
  certification_phrase_ar: string;
  verify_base_url: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface IssuedReportRow {
  id: string;
  serial_no: string;
  verify_code: string;
  report_key: string;
  title: string;
  title_ar: string | null;
  format: string;
  params: Record<string, unknown>;
  branch_id: string | null;
  content_sha256: string;
  row_count: number;
  issued_by: string | null;
  issued_by_name: string | null;
  issued_at: Date;
  status: 'valid' | 'revoked';
  revoked_at: Date | null;
  revoked_by: string | null;
  revoked_reason: string | null;
}

export interface IssueReportInput {
  report_key: string;
  title: string;
  title_ar?: string;
  format: string;
  params: Record<string, unknown>;
  branch_id?: string | null;
  content_sha256: string;
  row_count: number;
  user: { id: string; name: string };
  ip?: string | null;
}

/* what is printed on a certified report (header, footer and stamp) */
export interface CertificationStamp {
  serial_no: string;
  verify_code: string;
  verify_url: string;
  /* the text for the QR code: the verify URL plus the start of the hash */
  qr_payload: string;
  issued_at: string;
  content_sha256: string;
  certification_phrase: string;
  certification_phrase_ar: string;
  header: {
    org_name: string | null;
    org_name_ar: string | null;
    legal_name: string | null;
    tax_number: string | null;
    address: string | null;
    phone: string | null;
    header_note: string | null;
  };
  footer_text: string | null;
}

export interface VerifyResult {
  valid: boolean;
  status: 'valid' | 'revoked';
  serial_no: string;
  report_key: string;
  title: string;
  title_ar: string | null;
  format: string;
  issued_at: Date;
  params: Record<string, unknown>;
  branch_id: string | null;
  row_count: number;
  content_sha256: string;
  /* null when no hash was sent to compare */
  hash_match: boolean | null;
  org_name: string | null;
  revoked_at: Date | null;
}

@Injectable()
export class CertifiedReportsService {
  private readonly hits = new Map<string, { count: number; reset: number }>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: AuditLogService,
    private readonly config: ConfigService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  isCertifiable(key: string): boolean {
    return (CERTIFIABLE_REPORTS as readonly string[]).includes(key);
  }

  /* ----------------------------- template ---------------------------- */

  async getTemplate(): Promise<ReportTemplateRow> {
    const row = await this.db()('rpt_template')
      .withSchema(APP)
      .where({ id: 1 })
      .select<ReportTemplateRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'REPORT_TEMPLATE_MISSING',
        message: 'The report template row is missing (run the migration).',
      });
    }

    return row;
  }

  async updateTemplate(
    patch: Partial<Omit<ReportTemplateRow, 'id' | 'updated_at' | 'updated_by'>>,
    userId: string,
  ): Promise<{ before: ReportTemplateRow; after: ReportTemplateRow }> {
    const before = await this.getTemplate();
    const update: Record<string, unknown> = {
      updated_at: new Date(),
      updated_by: userId,
    };

    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) {
        update[key] = value;
      }
    }

    await this.db()('rpt_template')
      .withSchema(APP)
      .where({ id: 1 })
      .update(update);

    return { before, after: await this.getTemplate() };
  }

  /* ------------------------------ issue ------------------------------ */

  private newCode(): string {
    const bytes = randomBytes(CODE_LEN);
    let out = '';

    for (const byte of bytes) {
      out += ALPHABET[byte % ALPHABET.length];
    }

    return out;
  }

  private async nextSerial(year: number): Promise<string> {
    const result: { rows: { last_seq: number }[] } = await this.db().raw(
      `INSERT INTO ${APP}.rpt_serial_counters (year, last_seq) VALUES (?, 1)
       ON CONFLICT (year) DO UPDATE SET last_seq = ${APP}.rpt_serial_counters.last_seq + 1
       RETURNING last_seq`,
      [year],
    );

    return `RPT-${String(year)}-${String(result.rows[0].last_seq).padStart(6, '0')}`;
  }

  private baseUrl(template: ReportTemplateRow): string {
    const configured =
      template.verify_base_url ??
      this.config.get<string>('PUBLIC_BASE_URL') ??
      '';

    return configured.replace(/\/+$/, '');
  }

  stampOf(
    row: IssuedReportRow,
    template: ReportTemplateRow,
  ): CertificationStamp {
    const url = `${this.baseUrl(template)}/api/v1/reports/verify/${row.verify_code}`;

    return {
      serial_no: row.serial_no,
      verify_code: row.verify_code,
      verify_url: url,
      qr_payload: `${url}?h=${row.content_sha256.slice(0, 16)}`,
      issued_at: new Date(row.issued_at).toISOString(),
      content_sha256: row.content_sha256,
      certification_phrase: template.certification_phrase,
      certification_phrase_ar: template.certification_phrase_ar,
      header: {
        org_name: template.org_name,
        org_name_ar: template.org_name_ar,
        legal_name: template.legal_name,
        tax_number: template.tax_number,
        address: template.address,
        phone: template.phone,
        header_note: template.header_note,
      },
      footer_text: template.footer_text,
    };
  }

  /* registers one issued report and returns what must be printed on it */
  async issue(input: IssueReportInput): Promise<CertificationStamp> {
    if (!this.isCertifiable(input.report_key)) {
      throw new UnprocessableEntityException({
        code: 'REPORT_NOT_CERTIFIABLE',
        message: `'${input.report_key}' cannot be certified.`,
        certifiable: CERTIFIABLE_REPORTS,
      });
    }

    const template = await this.getTemplate();
    const serial = await this.nextSerial(new Date().getUTCFullYear());
    const [row] = await this.db()('rpt_issued_reports')
      .withSchema(APP)
      .insert({
        serial_no: serial,
        verify_code: this.newCode(),
        report_key: input.report_key,
        title: input.title,
        title_ar: input.title_ar ?? null,
        format: input.format,
        params: JSON.stringify(input.params),
        branch_id: input.branch_id ?? null,
        content_sha256: input.content_sha256,
        row_count: input.row_count,
        issued_by: input.user.id,
        issued_by_name: input.user.name,
      })
      .returning<IssuedReportRow[]>('*');

    await this.audit.record({
      module: 'RPT',
      action: 'reports.certified.issue',
      entityType: 'issued_report',
      entityId: row.id,
      actorUserId: input.user.id,
      actorName: input.user.name,
      branchId: input.branch_id ?? null,
      details: {
        serial_no: serial,
        report_key: input.report_key,
        format: input.format,
        sha256: input.content_sha256,
        params: input.params,
      },
      ip: input.ip ?? null,
    });

    return this.stampOf(row, template);
  }

  /* ------------------------------ registry --------------------------- */

  async list(query: {
    report_key?: string;
    status?: string;
    from?: string;
    to?: string;
    page: number;
    limit: number;
  }): Promise<{
    items: IssuedReportRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const build = () => {
      const q = this.db()('rpt_issued_reports').withSchema(APP);

      if (query.report_key) void q.where('report_key', query.report_key);
      if (query.status) void q.where('status', query.status);
      if (query.from) void q.where('issued_at', '>=', query.from);
      if (query.to) void q.where('issued_at', '<', `${query.to}T23:59:59.999Z`);

      return q;
    };
    const [items, count] = await Promise.all([
      build()
        .select<IssuedReportRow[]>('*')
        .orderBy('issued_at', 'desc')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items,
      total: Number(count?.count ?? 0),
      page: query.page,
      limit: query.limit,
    };
  }

  async get(
    id: string,
  ): Promise<IssuedReportRow & { stamp: CertificationStamp }> {
    const row = await this.db()('rpt_issued_reports')
      .withSchema(APP)
      .where(UUID_RE.test(id) ? { id } : { serial_no: id })
      .select<IssuedReportRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'ISSUED_REPORT_NOT_FOUND',
        message: 'Issued report was not found.',
      });
    }

    return { ...row, stamp: this.stampOf(row, await this.getTemplate()) };
  }

  async revoke(
    id: string,
    reason: string,
    user: { id: string; name: string },
    ip: string | null,
  ): Promise<IssuedReportRow> {
    const current = await this.get(id);

    if (current.status === 'revoked') {
      throw new UnprocessableEntityException({
        code: 'ISSUED_REPORT_ALREADY_REVOKED',
        message: 'This report was already revoked.',
      });
    }

    const [row] = await this.db()('rpt_issued_reports')
      .withSchema(APP)
      .where({ id: current.id })
      .update({
        status: 'revoked',
        revoked_at: new Date(),
        revoked_by: user.id,
        revoked_reason: reason,
      })
      .returning<IssuedReportRow[]>('*');

    await this.audit.record({
      module: 'RPT',
      action: 'reports.certified.revoke',
      entityType: 'issued_report',
      entityId: current.id,
      actorUserId: user.id,
      actorName: user.name,
      severity: 'warning',
      details: { serial_no: current.serial_no, reason },
      ip,
    });

    return row;
  }

  /* --------------------------- public verify ------------------------- */

  private throttle(ip: string): void {
    const now = Date.now();
    const entry = this.hits.get(ip);

    if (!entry || entry.reset < now) {
      this.hits.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });

      if (this.hits.size > 5000) {
        for (const [key, value] of this.hits) {
          if (value.reset < now) this.hits.delete(key);
        }
      }

      return;
    }

    entry.count += 1;

    if (entry.count > RATE_LIMIT) {
      throw new HttpException(
        {
          code: 'VERIFY_RATE_LIMITED',
          message: 'Too many verification requests. Try again in a minute.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /*
   * Public (no login): proves that a printed report was issued by this
   * system. Reveals the report title, period / filters, hash and status,
   * never the issuer, the data or any financial figure.
   */
  async verify(
    code: string,
    hash: string | undefined,
    ip: string,
  ): Promise<VerifyResult> {
    this.throttle(ip);

    const normalized = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    const row = await this.db()('rpt_issued_reports')
      .withSchema(APP)
      .where({ verify_code: normalized })
      .select<IssuedReportRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        valid: false,
        code: 'REPORT_NOT_FOUND',
        message: 'No report was issued with this code.',
      });
    }

    const template = await this.getTemplate();
    const wanted = hash?.toLowerCase();

    return {
      valid: row.status === 'valid',
      status: row.status,
      serial_no: row.serial_no,
      report_key: row.report_key,
      title: row.title,
      title_ar: row.title_ar,
      format: row.format,
      issued_at: row.issued_at,
      params: row.params,
      branch_id: row.branch_id,
      row_count: row.row_count,
      content_sha256: row.content_sha256,
      hash_match: wanted ? row.content_sha256.startsWith(wanted) : null,
      org_name: template.org_name,
      revoked_at: row.revoked_at,
    };
  }
}
