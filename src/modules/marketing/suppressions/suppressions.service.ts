import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import type { Page } from '../common/mkt-types';
import { isE164, normalizeEmail, rowsOf } from '../common/mkt-util';
import type {
  CreateSuppressionDto,
  ImportSuppressionsDto,
  LiftSuppressionDto,
  ListSuppressionsQueryDto,
} from '../dto/marketing.dto';
import { APP, CHANNELS, SUPPRESSION_REASONS } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';

export interface SuppressionRow {
  id: string;
  identifier_type: 'phone' | 'email' | 'customer';
  identifier_value: string;
  channel: string;
  reason: string;
  source: string;
  note: string | null;
  expires_at: Date | null;
  lifted_at: Date | null;
  lifted_by: string | null;
  lift_reason: string | null;
  created_at: Date;
  created_by: string | null;
}

/*
 * NOT-suppressed test for a crm_customers row. The entry matches by phone,
 * e-mail or customer id, and on channel "all" or the sending channel.
 * Placeholders: one channel value (the sending channel).
 */
export function notSuppressedSql(alias: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM ${APP}.mkt_suppressions s
     WHERE s.lifted_at IS NULL
       AND (s.expires_at IS NULL OR s.expires_at > now())
       AND s.channel IN ('all', ?)
       AND ((s.identifier_type = 'customer' AND s.identifier_value = ${alias}.id::text)
         OR (s.identifier_type = 'phone' AND s.identifier_value = ${alias}.phone)
         OR (s.identifier_type = 'email' AND s.identifier_value = lower(${alias}.email))))`;
}

function stateOf(row: SuppressionRow): 'active' | 'lifted' | 'expired' {
  if (row.lifted_at) return 'lifted';
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())
    return 'expired';

  return 'active';
}

function csvEscape(value: string | null): string {
  if (value === null) return '';

  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/*
 * FR-MKT-012 — the central do-not-contact list. Rows are never deleted:
 * lifting sets lifted_at / lift_reason (BR-MKT-15), expiry is implicit.
 */
@Injectable()
export class SuppressionsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private normalize(
    type: 'phone' | 'email' | 'customer',
    value: string,
  ): string {
    const v = value.trim();

    if (type === 'email') return normalizeEmail(v);
    if (type === 'phone') {
      /* accept 00962... and spaces, keep the + form used by the CRM */
      const cleaned = v.replace(/[\s()-]/g, '').replace(/^00/, '+');

      return cleaned;
    }

    return v;
  }

  private validate(
    type: 'phone' | 'email' | 'customer',
    value: string,
  ): string | null {
    if (type === 'phone' && !isE164(value))
      return 'invalid phone (E.164 required)';
    if (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
      return 'invalid email';
    if (
      type === 'customer' &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        value,
      )
    ) {
      return 'invalid customer id';
    }

    return null;
  }

  /* an expired entry still occupies the unique slot: retire it first */
  private async retireExpired(
    db: Knex | Knex.Transaction,
    type: string,
    value: string,
    channel: string,
  ): Promise<void> {
    await db('mkt_suppressions')
      .withSchema(APP)
      .where({ identifier_type: type, identifier_value: value, channel })
      .whereNull('lifted_at')
      .whereNotNull('expires_at')
      .where('expires_at', '<=', this.db().fn.now())
      .update({ lifted_at: this.db().fn.now(), lift_reason: 'expired' });
  }

  async add(
    dto: CreateSuppressionDto,
    user: AuthenticatedUserContext | null,
    sourceOverride?: string,
  ): Promise<SuppressionRow> {
    const value = this.normalize(dto.identifier_type, dto.identifier_value);
    const problem = this.validate(dto.identifier_type, value);

    if (problem) {
      throw new UnprocessableEntityException({
        code: 'MKT_SUPPRESSION_INVALID',
        message: problem,
      });
    }

    const channel = dto.channel ?? 'all';

    await this.retireExpired(this.db(), dto.identifier_type, value, channel);

    const existing = await this.db()('mkt_suppressions')
      .withSchema(APP)
      .where({
        identifier_type: dto.identifier_type,
        identifier_value: value,
        channel,
      })
      .whereNull('lifted_at')
      .select<SuppressionRow[]>('*')
      .first();

    if (existing) {
      throw new ConflictException({
        code: 'MKT_SUPPRESSION_EXISTS',
        message: 'This identifier is already suppressed on that channel.',
      });
    }

    const [row] = await this.db()('mkt_suppressions')
      .withSchema(APP)
      .insert({
        identifier_type: dto.identifier_type,
        identifier_value: value,
        channel,
        reason: dto.reason ?? 'manual',
        source: sourceOverride ?? 'staff',
        note: dto.note ?? null,
        expires_at: dto.expires_at ? new Date(dto.expires_at) : null,
        created_by: user ? user.claims.sub : null,
      })
      .returning<SuppressionRow[]>('*');

    return row;
  }

  /* used by the STOP keyword and bounce handling: never throws on duplicates */
  async addSilently(
    type: 'phone' | 'email' | 'customer',
    value: string,
    channel: 'all' | MessageChannel,
    reason: (typeof SUPPRESSION_REASONS)[number],
    source: string,
  ): Promise<void> {
    try {
      await this.add(
        { identifier_type: type, identifier_value: value, channel, reason },
        null,
        source,
      );
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
    }
  }

  /*
   * CSV import: identifier_type,identifier_value,channel,reason,note.
   * Bad rows are reported, good rows are kept (partial import).
   */
  async importCsv(dto: ImportSuppressionsDto, user: AuthenticatedUserContext) {
    const lines = dto.csv.split(/\r?\n/).filter((l) => l.trim() !== '');
    let added = 0;
    const rejected: { row: number; value: string; error: string }[] = [];

    for (let i = 0; i < lines.length; i += 1) {
      const cols = lines[i].split(',').map((c) => c.trim());

      if (i === 0 && cols[0].toLowerCase() === 'identifier_type') continue;

      const [type, value, channel, reason, note] = cols;

      if (type !== 'phone' && type !== 'email' && type !== 'customer') {
        rejected.push({
          row: i + 1,
          value: value ?? '',
          error: 'unknown identifier_type',
        });
        continue;
      }

      const ch = channel && channel !== '' ? channel : 'all';
      const allowedChannels: string[] = ['all', ...CHANNELS];
      const allowedReasons: string[] = [...SUPPRESSION_REASONS];

      if (!allowedChannels.includes(ch)) {
        rejected.push({
          row: i + 1,
          value: value ?? '',
          error: 'unknown channel',
        });
        continue;
      }

      if (reason && !allowedReasons.includes(reason)) {
        rejected.push({
          row: i + 1,
          value: value ?? '',
          error: 'unknown reason',
        });
        continue;
      }

      try {
        await this.add(
          {
            identifier_type: type,
            identifier_value: value ?? '',
            channel: ch as 'all' | MessageChannel,
            reason:
              (reason as (typeof SUPPRESSION_REASONS)[number] | undefined) ??
              'import',
            note: note || undefined,
          },
          user,
          dto.source,
        );
        added += 1;
      } catch (error) {
        const message =
          error instanceof ConflictException
            ? 'already suppressed'
            : error instanceof UnprocessableEntityException
              ? 'invalid value'
              : 'failed';

        rejected.push({ row: i + 1, value: value ?? '', error: message });
      }
    }

    return { added, rejected_count: rejected.length, rejected };
  }

  private listQuery(query: ListSuppressionsQueryDto): Knex.QueryBuilder {
    const q = this.db()('mkt_suppressions').withSchema(APP);

    if (query.channel) q.where({ channel: query.channel });
    if (query.reason) q.where({ reason: query.reason });
    if (query.q) q.whereILike('identifier_value', `%${query.q}%`);

    if (query.state === 'lifted') q.whereNotNull('lifted_at');
    if (query.state === 'active') {
      q.whereNull('lifted_at').where((w) => {
        w.whereNull('expires_at').orWhere(
          'expires_at',
          '>',
          this.db().fn.now(),
        );
      });
    }
    if (query.state === 'expired') {
      q.whereNull('lifted_at').where('expires_at', '<=', this.db().fn.now());
    }

    return q;
  }

  async list(
    query: ListSuppressionsQueryDto,
  ): Promise<Page<SuppressionRow & { state: string }>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const [{ count }] =
      await this.listQuery(query).count<{ count: string }[]>('id as count');
    const rows = await this.listQuery(query)
      .select<SuppressionRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: rows.map((r) => ({ ...r, state: stateOf(r) })),
      total: Number(count),
      page,
      limit,
    };
  }

  async exportCsv(query: ListSuppressionsQueryDto): Promise<string> {
    const rows = await this.listQuery(query)
      .select<SuppressionRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(100000);
    const head =
      'identifier_type,identifier_value,channel,reason,source,state,expires_at,created_at,lift_reason';
    const lines = rows.map((r) =>
      [
        r.identifier_type,
        csvEscape(r.identifier_value),
        r.channel,
        r.reason,
        csvEscape(r.source),
        stateOf(r),
        r.expires_at ? new Date(r.expires_at).toISOString() : '',
        new Date(r.created_at).toISOString(),
        csvEscape(r.lift_reason),
      ].join(','),
    );

    return [head, ...lines].join('\n');
  }

  async lift(
    id: string,
    dto: LiftSuppressionDto,
    user: AuthenticatedUserContext,
  ): Promise<SuppressionRow> {
    const row = await this.db()('mkt_suppressions')
      .withSchema(APP)
      .where({ id })
      .select<SuppressionRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'MKT_SUPPRESSION_NOT_FOUND',
        message: 'Suppression entry was not found.',
      });
    }

    if (row.lifted_at) {
      throw new ConflictException({
        code: 'MKT_SUPPRESSION_ALREADY_LIFTED',
        message: 'This entry was already lifted.',
      });
    }

    if (dto.reason.trim().length < 10) {
      throw new UnprocessableEntityException({
        code: 'REASON_REQUIRED',
        message: 'A reason of at least 10 characters is required.',
      });
    }

    await this.db()('mkt_suppressions').withSchema(APP).where({ id }).update({
      lifted_at: this.db().fn.now(),
      lifted_by: user.claims.sub,
      lift_reason: dto.reason.trim(),
    });

    return this.db()('mkt_suppressions')
      .withSchema(APP)
      .where({ id })
      .select<SuppressionRow[]>('*')
      .first()
      .then((r) => r as SuppressionRow);
  }

  /* delivery-time check for one customer (BR-MKT-05) */
  async isSuppressed(
    customerId: string,
    channel: MessageChannel,
  ): Promise<boolean> {
    const result: unknown = await this.db().raw(
      `SELECT 1 AS hit FROM ${APP}.crm_customers c
        WHERE c.id = ? AND NOT (${notSuppressedSql('c')})`,
      [customerId, channel],
    );

    return rowsOf<{ hit: number }>(result).length > 0;
  }
}
