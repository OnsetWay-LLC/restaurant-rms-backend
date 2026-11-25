import { createHash } from 'node:crypto';

import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { buildCsv } from '../../system-tools/common/csv-writer';
import type { CsvValue } from '../../system-tools/common/csv-writer';
import { loadPolicy, retentionYearsOf } from '../common/ein-policy';
import type { DocumentRow } from '../common/ein-types';
import type {
  ArchiveExportQueryDto,
  ArchiveListQueryDto,
} from '../dto/einvoicing-wave.dto';
import { APP, ERR } from '../einvoicing.constants';

/* an export is built in memory: above this many documents the period must be split */
const MAX_EXPORT_DOCUMENTS = 20000;

export interface ArchiveRow {
  document_id: string;
  branch_id: string;
  country_code: string;
  local_number: string;
  uuid: string;
  source_type: string;
  document_kind: string;
  status: string;
  currency_code: string | null;
  total_amount: string | null;
  authority_reference: string | null;
  accepted_at: Date | null;
  archived_at: Date;
  archived_by: string | null;
  retention_until: string;
  content_sha256: string;
}

export interface ArchiveView extends ArchiveRow {
  /* the retention period is over; informational: the system never deletes archive rows */
  retention_elapsed: boolean;
}

export interface ArchiveExportResult {
  filename: string;
  contentType: string;
  data: Buffer;
  count: number;
}

export interface ExportHistoryRow {
  id: string;
  actor_user_id: string | null;
  created_at: Date;
  details: unknown;
}

function sha256(document: DocumentRow): string {
  return createHash('sha256')
    .update(document.request_payload ?? '')
    .update('\u0000')
    .update(JSON.stringify(document.response_payload ?? null))
    .update('\u0000')
    .update(document.qr_payload ?? '')
    .update('\u0000')
    .update(document.authority_reference ?? '')
    .digest('hex');
}

/*
 * FR-EIV-018 / BR-EIV-11 - archive, retention and export.
 *
 * ein_documents already refuses DELETE and any change of an accepted document
 * (trigger). The archive adds, for every ACCEPTED document: an append-only
 * marker with a content hash (tamper evidence) and the retention date
 * (accepted date + years of the country policy). Nothing here deletes anything,
 * and ein_document_archive itself rejects UPDATE / DELETE. Every export is
 * written to ein_audit (who, period, branch, how many).
 */
@Injectable()
export class EinArchiveService {
  private readonly logger = new Logger(EinArchiveService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* archives one accepted document (idempotent) */
  async archiveDocument(
    documentId: string,
    userId: string | null,
  ): Promise<ArchiveRow> {
    return this.db().transaction(async (trx) => {
      const doc = await trx('ein_documents')
        .withSchema(APP)
        .where({ id: documentId })
        .select<DocumentRow[]>('*')
        .first();

      if (!doc) {
        throw new NotFoundException({
          code: ERR.DOCUMENT_NOT_FOUND,
          message: 'E-invoice document was not found.',
        });
      }

      if (doc.status !== 'accepted' || !doc.accepted_at) {
        throw new UnprocessableEntityException({
          code: ERR.ARCHIVE_NOT_ELIGIBLE,
          message: 'Only an accepted document can be archived.',
          status: doc.status,
        });
      }

      const policy = await loadPolicy(trx);
      const years = retentionYearsOf(policy, doc.country_code);

      await trx.raw(
        `INSERT INTO ${APP}.ein_document_archive
           (document_id, branch_id, country_code, archived_by, retention_until, content_sha256)
         VALUES (?, ?, ?, ?, (?::timestamptz)::date + (?::int * interval '1 year'), ?)
         ON CONFLICT (document_id) DO NOTHING`,
        [
          doc.id,
          doc.branch_id,
          doc.country_code,
          userId,
          doc.accepted_at,
          years,
          sha256(doc),
        ],
      );

      const created = await trx('ein_audit')
        .withSchema(APP)
        .where({ document_id: doc.id, action: 'archive' })
        .select<{ id: string }[]>('id')
        .first();

      if (!created) {
        await trx('ein_audit')
          .withSchema(APP)
          .insert({
            document_id: doc.id,
            country_code: doc.country_code,
            action: 'archive',
            actor_user_id: userId,
            details: JSON.stringify({ retention_years: years }),
          });
      }

      return this.requireArchive(trx, doc.id);
    });
  }

  private async requireArchive(
    db: Knex | Knex.Transaction,
    documentId: string,
  ): Promise<ArchiveRow> {
    const row = await db('ein_document_archive as a')
      .withSchema(APP)
      .join('ein_documents as d', 'd.id', 'a.document_id')
      .where('a.document_id', documentId)
      .select<ArchiveRow[]>(this.columns());

    if (!row[0]) {
      throw new NotFoundException({
        code: ERR.DOCUMENT_NOT_FOUND,
        message: 'The document is not archived.',
      });
    }

    return row[0];
  }

  private columns(): string[] {
    return [
      'a.document_id',
      'a.branch_id',
      'a.country_code',
      'd.local_number',
      'd.uuid',
      'd.source_type',
      'd.document_kind',
      'd.status',
      'd.currency_code',
      'd.total_amount',
      'd.authority_reference',
      'd.accepted_at',
      'a.archived_at',
      'a.archived_by',
      'a.retention_until',
      'a.content_sha256',
    ];
  }

  /* archives accepted documents that are not archived yet (job and manual run) */
  async archiveDue(
    limit: number,
    userId: string | null,
    window?: {
      from: string;
      to: string;
      branchId?: string;
      countryCode?: string;
    },
  ): Promise<number> {
    const q = this.db()('ein_documents as d')
      .withSchema(APP)
      .leftJoin('ein_document_archive as a', 'a.document_id', 'd.id')
      .where('d.status', 'accepted')
      .whereNull('a.document_id')
      .orderBy('d.accepted_at')
      .limit(limit);

    if (window) {
      void q
        .where('d.accepted_at', '>=', window.from)
        .where('d.accepted_at', '<', this.db().raw('?::date + 1', [window.to]));

      if (window.branchId) void q.where('d.branch_id', window.branchId);
      if (window.countryCode)
        void q.where('d.country_code', window.countryCode);
    }

    const due = await q.select<{ id: string }[]>('d.id');
    let done = 0;

    for (const row of due) {
      try {
        await this.archiveDocument(row.id, userId);
        done += 1;
      } catch (error) {
        this.logger.warn(`Archive of ${row.id} failed: ${String(error)}`);
      }
    }

    return done;
  }

  async list(
    query: ArchiveListQueryDto,
    scope: DataScope,
  ): Promise<{
    items: ArchiveView[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const filtered = (): Knex.QueryBuilder => {
      const q = this.db()('ein_document_archive as a')
        .withSchema(APP)
        .join('ein_documents as d', 'd.id', 'a.document_id');

      applyBranchScope(q, 'a.branch_id', scope);

      if (query.branch_id) {
        assertBranchInScope(scope, query.branch_id);
        void q.where('a.branch_id', query.branch_id);
      }

      if (query.country_code)
        void q.where('a.country_code', query.country_code);
      if (query.from) void q.where('d.accepted_at', '>=', query.from);
      if (query.to)
        void q.where(
          'd.accepted_at',
          '<',
          this.db().raw('?::date + 1', [query.to]),
        );

      return q;
    };
    const rows = await filtered()
      .orderBy('d.accepted_at', 'desc')
      .limit(limit)
      .offset(offset)
      .select<ArchiveRow[]>(this.columns());
    const count = await filtered()
      .count({ count: '*' })
      .first<{ count: string } | undefined>();
    const today = new Date().toISOString().slice(0, 10);

    return {
      items: rows.map((r) => ({
        ...r,
        retention_elapsed: String(r.retention_until).slice(0, 10) < today,
      })),
      total: Number(count?.count ?? 0),
      limit,
      offset,
    };
  }

  /* the archive package of a period: CSV index or JSON (optionally with the signed XML) */
  async export(
    query: ArchiveExportQueryDto,
    scope: DataScope,
    userId: string,
  ): Promise<ArchiveExportResult> {
    if (query.from > query.to) {
      throw new UnprocessableEntityException({
        code: ERR.ARCHIVE_RANGE_INVALID,
        message: 'from cannot be after to.',
      });
    }

    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    /* nothing accepted in the period may be missing from the package */
    await this.archiveDue(2000, userId, {
      from: query.from,
      to: query.to,
      branchId: query.branch_id,
      countryCode: query.country_code,
    });

    const q = this.db()('ein_document_archive as a')
      .withSchema(APP)
      .join('ein_documents as d', 'd.id', 'a.document_id')
      .where('d.accepted_at', '>=', query.from)
      .where('d.accepted_at', '<', this.db().raw('?::date + 1', [query.to]));

    applyBranchScope(q, 'a.branch_id', scope);

    if (query.branch_id) void q.where('a.branch_id', query.branch_id);
    if (query.country_code) void q.where('a.country_code', query.country_code);

    const total = await q
      .clone()
      .count({ count: '*' })
      .first<{ count: string } | undefined>();

    if (Number(total?.count ?? 0) > MAX_EXPORT_DOCUMENTS) {
      throw new UnprocessableEntityException({
        code: ERR.ARCHIVE_RANGE_INVALID,
        message: `The period holds more than ${String(MAX_EXPORT_DOCUMENTS)} documents; export it in smaller periods.`,
      });
    }

    const format = query.format ?? 'csv';
    const withPayloads = format === 'json' && query.include_payloads === 'true';
    const rows = await q.orderBy('d.accepted_at').select<
      (ArchiveRow & {
        net_amount: string | null;
        tax_amount: string | null;
        request_payload: string | null;
        response_payload: unknown;
        qr_payload: string | null;
      })[]
    >([...this.columns(), 'd.net_amount', 'd.tax_amount', 'd.request_payload', 'd.response_payload', 'd.qr_payload']);
    const stamp = `${query.from}_${query.to}`;
    let result: ArchiveExportResult;

    if (format === 'json') {
      const body = rows.map((r) => ({
        document_id: r.document_id,
        local_number: r.local_number,
        uuid: r.uuid,
        source_type: r.source_type,
        document_kind: r.document_kind,
        country_code: r.country_code,
        branch_id: r.branch_id,
        status: r.status,
        currency_code: r.currency_code,
        net_amount: r.net_amount,
        tax_amount: r.tax_amount,
        total_amount: r.total_amount,
        authority_reference: r.authority_reference,
        accepted_at: r.accepted_at,
        archived_at: r.archived_at,
        retention_until: r.retention_until,
        content_sha256: r.content_sha256,
        ...(withPayloads
          ? {
              signed_xml: r.request_payload,
              authority_response: r.response_payload,
              qr_payload: r.qr_payload,
            }
          : {}),
      }));

      result = {
        filename: `einvoice-archive-${stamp}.json`,
        contentType: 'application/json; charset=utf-8',
        data: Buffer.from(
          JSON.stringify({
            from: query.from,
            to: query.to,
            count: rows.length,
            documents: body,
          }),
          'utf8',
        ),
        count: rows.length,
      };
    } else {
      const headers = [
        'local_number',
        'uuid',
        'source_type',
        'document_kind',
        'country_code',
        'branch_id',
        'status',
        'currency_code',
        'net_amount',
        'tax_amount',
        'total_amount',
        'authority_reference',
        'accepted_at',
        'archived_at',
        'retention_until',
        'content_sha256',
      ];
      const lines: CsvValue[][] = rows.map((r) => [
        r.local_number,
        r.uuid,
        r.source_type,
        r.document_kind,
        r.country_code,
        r.branch_id,
        r.status,
        r.currency_code,
        r.net_amount,
        r.tax_amount,
        r.total_amount,
        r.authority_reference,
        r.accepted_at,
        r.archived_at,
        String(r.retention_until).slice(0, 10),
        r.content_sha256,
      ]);

      result = {
        filename: `einvoice-archive-${stamp}.csv`,
        contentType: 'text/csv; charset=utf-8',
        data: buildCsv(headers, lines),
        count: rows.length,
      };
    }

    await this.db()('ein_audit')
      .withSchema(APP)
      .insert({
        document_id: null,
        country_code: query.country_code ?? null,
        action: 'archive_export',
        actor_user_id: userId,
        details: JSON.stringify({
          from: query.from,
          to: query.to,
          branch_id: query.branch_id ?? null,
          country_code: query.country_code ?? null,
          format,
          include_payloads: withPayloads,
          documents: rows.length,
        }),
      });

    return result;
  }

  /* who exported what (read from the audit trail) */
  async exportHistory(limit: number): Promise<{ items: ExportHistoryRow[] }> {
    const items = await this.db()('ein_audit')
      .withSchema(APP)
      .where({ action: 'archive_export' })
      .orderBy('id', 'desc')
      .limit(limit)
      .select<ExportHistoryRow[]>(
        'id',
        'actor_user_id',
        'created_at',
        'details',
      );

    return { items };
  }
}
