import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import type {
  CreateReasonDto,
  ListReasonsQueryDto,
  RejectionCategory,
  UpdateReasonDto,
} from '../dto/einvoicing-wave.dto';
import { APP, ERR } from '../einvoicing.constants';

export interface ReasonRow {
  id: string;
  country_code: string;
  error_code: string;
  category: RejectionCategory;
  message_ar: string;
  message_en: string | null;
  suggested_action_ar: string;
  suggested_action_en: string | null;
  is_retryable: boolean;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

/* what the documents view shows next to the raw authority code (BR-EIV-06) */
export interface RejectionView {
  raw_code: string;
  raw_message: string | null;
  /* false: the code is not in the catalog yet (category 'unknown', raw code shown in full) */
  known: boolean;
  category: RejectionCategory;
  message_ar: string | null;
  message_en: string | null;
  suggested_action_ar: string | null;
  suggested_action_en: string | null;
  is_retryable: boolean | null;
  reason_id: string | null;
}

export interface ReasonInput {
  country_code: string;
  last_error_code: string | null;
  last_error_message: string | null;
}

const NOT_FOUND = {
  code: ERR.REASON_NOT_FOUND,
  message: 'Rejection reason was not found.',
};

/*
 * FR-EIV-013 - rejection reason catalog. Composite key (country, raw code), so the
 * same raw code of two authorities can mean different things. The mapping is
 * resolved when a document is READ, so a new catalog row also applies to every
 * historical document that carried that code.
 */
@Injectable()
export class EinRejectionService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async list(query: ListReasonsQueryDto): Promise<{ items: ReasonRow[] }> {
    const q = this.db()('ein_rejection_reason_catalog').withSchema(APP);

    if (query.country_code) void q.where('country_code', query.country_code);
    if (query.category) void q.where('category', query.category);
    if (query.q) {
      void q.where((b) => {
        void b
          .whereILike('error_code', `%${query.q ?? ''}%`)
          .orWhereILike('message_ar', `%${query.q ?? ''}%`)
          .orWhereILike('message_en', `%${query.q ?? ''}%`);
      });
    }

    const items = await q
      .orderBy(['country_code', 'error_code'])
      .select<ReasonRow[]>('*');

    return { items };
  }

  async create(dto: CreateReasonDto, userId: string): Promise<ReasonRow> {
    const exists = await this.db()('ein_rejection_reason_catalog')
      .withSchema(APP)
      .where({ country_code: dto.country_code, error_code: dto.error_code })
      .select<{ id: string }[]>('id')
      .first();

    if (exists) {
      throw new ConflictException({
        code: ERR.REASON_EXISTS,
        message:
          'This raw code is already in the catalog for the country; edit it instead.',
        reason_id: exists.id,
      });
    }

    const [row] = await this.db()('ein_rejection_reason_catalog')
      .withSchema(APP)
      .insert({
        country_code: dto.country_code,
        error_code: dto.error_code,
        category: dto.category,
        message_ar: dto.message_ar,
        message_en: dto.message_en ?? null,
        suggested_action_ar: dto.suggested_action_ar,
        suggested_action_en: dto.suggested_action_en ?? null,
        is_retryable: dto.is_retryable ?? false,
        created_by: userId,
      })
      .returning<ReasonRow[]>('*');

    return row;
  }

  async update(
    id: string,
    dto: UpdateReasonDto,
    userId: string,
  ): Promise<ReasonRow> {
    const patch: Record<string, unknown> = {
      updated_at: new Date(),
      updated_by: userId,
    };

    for (const key of [
      'category',
      'message_ar',
      'message_en',
      'suggested_action_ar',
      'suggested_action_en',
      'is_retryable',
      'is_active',
    ] as const) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }

    const [row] = await this.db()('ein_rejection_reason_catalog')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<ReasonRow[]>('*');

    if (!row) throw new NotFoundException(NOT_FOUND);

    return row;
  }

  /*
   * Raw codes of rejected / failed documents that the catalog does not know
   * yet (the "alert the product team" list of FR-EIV-013).
   */
  async unmapped(): Promise<{
    items: {
      country_code: string;
      error_code: string;
      documents: number;
      last_seen_at: Date;
    }[];
  }> {
    const result = await this.db().raw<{
      rows: {
        country_code: string;
        error_code: string;
        documents: string;
        last_seen_at: Date;
      }[];
    }>(
      `SELECT d.country_code, d.last_error_code AS error_code,
              count(*)::text AS documents, max(d.updated_at) AS last_seen_at
         FROM ${APP}.ein_documents d
        WHERE d.status IN ('rejected','failed')
          AND d.last_error_code IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM ${APP}.ein_rejection_reason_catalog c
             WHERE c.country_code = d.country_code
               AND c.error_code = d.last_error_code
               AND c.is_active)
        GROUP BY d.country_code, d.last_error_code
        ORDER BY count(*) DESC`,
    );

    return {
      items: result.rows.map((r) => ({
        country_code: r.country_code,
        error_code: r.error_code,
        documents: Number(r.documents),
        last_seen_at: r.last_seen_at,
      })),
    };
  }

  /* the catalog entry of each document that has an error code (null = no error) */
  async resolve(rows: ReasonInput[]): Promise<(RejectionView | null)[]> {
    const wanted = rows.filter((r) => r.last_error_code);

    if (wanted.length === 0) return rows.map(() => null);

    const countries = [...new Set(wanted.map((r) => r.country_code))];
    const codes = [...new Set(wanted.map((r) => r.last_error_code ?? ''))];
    const catalog = await this.db()('ein_rejection_reason_catalog')
      .withSchema(APP)
      .whereIn('country_code', countries)
      .whereIn('error_code', codes)
      .where({ is_active: true })
      .select<ReasonRow[]>('*');
    const byKey = new Map(
      catalog.map((c) => [`${c.country_code}|${c.error_code}`, c]),
    );

    return rows.map((r) => {
      if (!r.last_error_code) return null;

      const hit = byKey.get(`${r.country_code}|${r.last_error_code}`);

      if (!hit) {
        return {
          raw_code: r.last_error_code,
          raw_message: r.last_error_message,
          known: false,
          category: 'unknown',
          message_ar: null,
          message_en: null,
          suggested_action_ar: null,
          suggested_action_en: null,
          is_retryable: null,
          reason_id: null,
        };
      }

      return {
        raw_code: r.last_error_code,
        raw_message: r.last_error_message,
        known: true,
        category: hit.category,
        message_ar: hit.message_ar,
        message_en: hit.message_en,
        suggested_action_ar: hit.suggested_action_ar,
        suggested_action_en: hit.suggested_action_en,
        is_retryable: hit.is_retryable,
        reason_id: hit.id,
      };
    });
  }
}
