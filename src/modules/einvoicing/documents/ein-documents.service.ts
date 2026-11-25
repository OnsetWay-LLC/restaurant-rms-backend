import { Injectable, NotFoundException } from '@nestjs/common';
import type { Knex } from 'knex';

import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type {
  AttemptRow,
  DocumentRow,
  DocumentSummary,
} from '../common/ein-types';
import type {
  ListDocumentsQueryDto,
  SummaryQueryDto,
} from '../dto/einvoicing.dto';
import { APP, ERR } from '../einvoicing.constants';
import { EinRejectionService } from '../rejection/ein-rejection.service';
import type { RejectionView } from '../rejection/ein-rejection.service';

/* every column except the bulky payloads */
const SUMMARY_COLUMNS = [
  'id',
  'source_type',
  'source_id',
  'branch_id',
  'country_code',
  'document_kind',
  'local_number',
  'uuid',
  'icv',
  'status',
  'submission_attempts',
  'auto_attempts',
  'next_attempt_at',
  'last_error_code',
  'last_error_message',
  'authority_reference',
  'qr_payload',
  'qr_is_final',
  'currency_code',
  'net_amount',
  'tax_amount',
  'total_amount',
  'ref_document_id',
  'document_hash',
  'deadline_at',
  'submitted_at',
  'accepted_at',
  'created_at',
  'updated_at',
];

/* FR-EIV-013: the raw authority code next to its classified, actionable text */
export interface DocumentWithRejection extends DocumentSummary {
  rejection: RejectionView | null;
}

export interface DocumentDetail extends DocumentWithRejection {
  request_payload: string | null;
  response_payload: unknown;
  attempts: AttemptRow[];
}

export interface QrView {
  document_id: string;
  local_number: string;
  uuid: string;
  status: string;
  authority_reference: string | null;
  /* the text to turn into a QR code on the printed invoice */
  qr_payload: string;
}

export interface CountBucket {
  country_code: string;
  status: string;
  count: number;
  total_amount: string;
}

export interface SummaryView {
  by_country_status: CountBucket[];
  by_status: Record<string, number>;
  by_source_type: { source_type: string; status: string; count: number }[];
  oldest_pending_at: Date | null;
  needs_attention: number;
  /* documents with a reporting deadline (Saudi 24 h) that are not accepted yet */
  past_deadline: number;
  near_deadline: number;
}

/* "nearing the deadline" = less than this many hours left */
const NEAR_DEADLINE_HOURS = 4;

@Injectable()
export class EinDocumentsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly rejections: EinRejectionService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* the row, after the branch scope check of the caller */
  async requireInScope(id: string, scope: DataScope): Promise<DocumentRow> {
    const row = await this.db()('ein_documents')
      .withSchema(APP)
      .where({ id })
      .select<DocumentRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: ERR.DOCUMENT_NOT_FOUND,
        message: 'E-invoice document was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async list(
    query: ListDocumentsQueryDto,
    scope: DataScope,
  ): Promise<{
    items: DocumentWithRejection[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const filtered = (): Knex.QueryBuilder => {
      const q = this.db()('ein_documents').withSchema(APP);

      applyBranchScope(q, 'branch_id', scope);

      if (query.branch_id) {
        assertBranchInScope(scope, query.branch_id);
        void q.where('branch_id', query.branch_id);
      }

      if (query.status) void q.where('status', query.status);
      if (query.country_code) void q.where('country_code', query.country_code);
      if (query.source_type) void q.where('source_type', query.source_type);
      if (query.source_id) void q.where('source_id', query.source_id);
      if (query.document_kind)
        void q.where('document_kind', query.document_kind);
      if (query.local_number)
        void q.whereILike('local_number', `%${query.local_number}%`);
      if (query.from) void q.where('created_at', '>=', query.from);
      if (query.to)
        void q.where(
          'created_at',
          '<',
          this.db().raw('?::date + 1', [query.to]),
        );

      return q;
    };
    const items = await filtered()
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset)
      .select<DocumentSummary[]>(SUMMARY_COLUMNS);
    const count = await filtered()
      .count({ count: '*' })
      .first<{ count: string } | undefined>();

    const reasons = await this.rejections.resolve(items);

    return {
      items: items.map((item, index) => ({
        ...item,
        rejection: reasons[index],
      })),
      total: Number(count?.count ?? 0),
      limit,
      offset,
    };
  }

  async get(id: string, scope: DataScope): Promise<DocumentDetail> {
    const row = await this.requireInScope(id, scope);
    const attempts = await this.db()('ein_attempts')
      .withSchema(APP)
      .where({ document_id: id })
      .orderBy('attempt_no', 'desc')
      .select<AttemptRow[]>('*');
    const [rejection] = await this.rejections.resolve([row]);

    return {
      ...this.toSummary(row),
      rejection,
      request_payload: row.request_payload,
      response_payload: row.response_payload,
      attempts,
    };
  }

  /* the summary form of a row (what the action endpoints return) */
  toSummary(row: DocumentRow): DocumentSummary {
    const copy: Partial<DocumentRow> = { ...row };

    delete copy.claimed_until;
    delete copy.request_payload;
    delete copy.response_payload;

    return copy as DocumentSummary;
  }

  async attempts(
    id: string,
    scope: DataScope,
  ): Promise<{ items: AttemptRow[] }> {
    await this.requireInScope(id, scope);

    const items = await this.db()('ein_attempts')
      .withSchema(APP)
      .where({ document_id: id })
      .orderBy('attempt_no', 'desc')
      .select<AttemptRow[]>('*');

    return { items };
  }

  async qr(id: string, scope: DataScope): Promise<QrView> {
    const row = await this.requireInScope(id, scope);

    if (row.status !== 'accepted' || !row.qr_payload) {
      throw new NotFoundException({
        code: ERR.QR_NOT_AVAILABLE,
        message:
          'The QR code exists only after the authority accepted the document.',
        status: row.status,
      });
    }

    return {
      document_id: row.id,
      local_number: row.local_number,
      uuid: row.uuid,
      status: row.status,
      authority_reference: row.authority_reference,
      qr_payload: row.qr_payload,
    };
  }

  async summary(
    query: SummaryQueryDto,
    scope: DataScope,
  ): Promise<SummaryView> {
    const base = (): Knex.QueryBuilder => {
      const q = this.db()('ein_documents').withSchema(APP);

      applyBranchScope(q, 'branch_id', scope);

      if (query.branch_id) {
        assertBranchInScope(scope, query.branch_id);
        void q.where('branch_id', query.branch_id);
      }

      if (query.from) void q.where('created_at', '>=', query.from);
      if (query.to)
        void q.where(
          'created_at',
          '<',
          this.db().raw('?::date + 1', [query.to]),
        );

      return q;
    };
    const byCountry = await base()
      .groupBy('country_code', 'status')
      .orderBy(['country_code', 'status'])
      .select<
        {
          country_code: string;
          status: string;
          count: string;
          total: string | null;
        }[]
      >(
        'country_code',
        'status',
        this.db().raw('count(*)::text as count'),
        this.db().raw('coalesce(sum(total_amount), 0)::text as total'),
      );
    const bySource = await base()
      .groupBy('source_type', 'status')
      .orderBy(['source_type', 'status'])
      .select<{ source_type: string; status: string; count: string }[]>(
        'source_type',
        'status',
        this.db().raw('count(*)::text as count'),
      );
    const oldest = await base()
      .where('status', 'pending')
      .min({ min: 'created_at' })
      .first<{ min: Date | null } | undefined>();
    const deadlines = await base()
      .whereNotNull('deadline_at')
      .whereIn('status', ['draft', 'pending', 'submitted', 'failed'])
      .select<{ past: string; near: string }[]>(
        this.db().raw(
          'count(*) filter (where deadline_at < now())::text as past',
        ),
        this.db().raw(
          "count(*) filter (where deadline_at >= now() and deadline_at < now() + (? * interval '1 hour'))::text as near",
          [NEAR_DEADLINE_HOURS],
        ),
      );
    const byStatus: Record<string, number> = {};

    for (const row of byCountry) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + Number(row.count);
    }

    return {
      by_country_status: byCountry.map((r) => ({
        country_code: r.country_code,
        status: r.status,
        count: Number(r.count),
        total_amount: r.total ?? '0',
      })),
      by_status: byStatus,
      by_source_type: bySource.map((r) => ({
        source_type: r.source_type,
        status: r.status,
        count: Number(r.count),
      })),
      oldest_pending_at: oldest?.min ?? null,
      needs_attention: (byStatus.failed ?? 0) + (byStatus.rejected ?? 0),
      past_deadline: Number(deadlines[0]?.past ?? 0),
      near_deadline: Number(deadlines[0]?.near ?? 0),
    };
  }
}
