import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import { rowsOf, zonedParts, zonedToUtc } from '../common/mkt-util';
import type {
  CreateBudgetDto,
  SpendReportQueryDto,
} from '../dto/marketing.dto';
import { APP } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';

export interface BudgetRow {
  id: string;
  channel: string;
  period_month: string;
  limit_amount: string;
  created_at: Date;
}

/*
 * FR-MKT-009 — monthly spend caps, per channel or for all channels ("all").
 * "Spent" is not stored: it is the sum of cost_amount of the messages that
 * reached the provider in the month, so it can never drift from the messages.
 */
@Injectable()
export class BudgetsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* [start, end) of a calendar month in the restaurant's time zone */
  private async monthBounds(
    periodMonth: string,
  ): Promise<{ start: Date; end: Date }> {
    const tz = (await this.restaurant.getProfile()).timezone;
    const [y, m] = periodMonth.split('-').map(Number);
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;

    return {
      start: zonedToUtc(y, m, 1, 0, 0, tz),
      end: zonedToUtc(nextY, nextM, 1, 0, 0, tz),
    };
  }

  async currentMonth(): Promise<string> {
    const tz = (await this.restaurant.getProfile()).timezone;
    const p = zonedParts(new Date(), tz);

    return `${String(p.y).padStart(4, '0')}-${String(p.m).padStart(2, '0')}`;
  }

  async spent(
    periodMonth: string,
    channel: 'all' | MessageChannel,
  ): Promise<Decimal> {
    const { start, end } = await this.monthBounds(periodMonth);
    const q = this.db()('mkt_messages')
      .withSchema(APP)
      .whereIn('status', ['sent', 'delivered'])
      .where('sent_at', '>=', start)
      .where('sent_at', '<', end);

    if (channel !== 'all') q.where({ channel });

    const [row] = await q.sum<{ total: string | null }[]>(
      'cost_amount as total',
    );

    return new Decimal(row?.total ?? '0');
  }

  async create(
    dto: CreateBudgetDto,
    user: AuthenticatedUserContext,
  ): Promise<BudgetRow> {
    const channel = dto.channel ?? 'all';
    const period = `${dto.period_month}-01`;
    const clash = await this.db()('mkt_budgets')
      .withSchema(APP)
      .where({ channel, period_month: period })
      .select<{ id: string }[]>('id')
      .first();

    if (clash) {
      throw new ConflictException({
        code: 'MKT_BUDGET_EXISTS',
        message:
          'A budget already exists for this channel and month. Edit it instead.',
      });
    }

    const [row] = await this.db()('mkt_budgets')
      .withSchema(APP)
      .insert({
        channel,
        period_month: period,
        limit_amount: dto.limit_amount,
        created_by: user.claims.sub,
      })
      .returning<BudgetRow[]>('*');

    return row;
  }

  async update(
    id: string,
    limit: string,
    user: AuthenticatedUserContext,
  ): Promise<BudgetRow> {
    const count = await this.db()('mkt_budgets')
      .withSchema(APP)
      .where({ id })
      .update({
        limit_amount: limit,
        updated_at: this.db().fn.now(),
        updated_by: user.claims.sub,
      });

    if (count === 0) {
      throw new NotFoundException({
        code: 'MKT_BUDGET_NOT_FOUND',
        message: 'Budget was not found.',
      });
    }

    return this.db()('mkt_budgets')
      .withSchema(APP)
      .where({ id })
      .select<BudgetRow[]>(
        'id',
        'channel',
        this.db().raw(`to_char(period_month, 'YYYY-MM') AS period_month`),
        'limit_amount',
        'created_at',
      )
      .first()
      .then((r) => r as BudgetRow);
  }

  async list(period?: string) {
    const q = this.db()('mkt_budgets')
      .withSchema(APP)
      .select<BudgetRow[]>(
        'id',
        'channel',
        this.db().raw(`to_char(period_month, 'YYYY-MM') AS period_month`),
        'limit_amount',
        'created_at',
      )
      .orderBy([
        { column: 'period_month', order: 'desc' },
        { column: 'channel', order: 'asc' },
      ]);

    if (period) q.where({ period_month: `${period}-01` });

    const rows = await q;
    const items = [];

    for (const r of rows) {
      const spent = await this.spent(
        r.period_month,
        r.channel as 'all' | MessageChannel,
      );

      items.push({
        ...r,
        spent: spent.toFixed(4),
        remaining: new Decimal(r.limit_amount).minus(spent).toFixed(4),
      });
    }

    return { items };
  }

  /* the tightest remaining amount over the "all" and the channel budget; null = no cap */
  async remaining(channel: MessageChannel): Promise<Decimal | null> {
    const period = await this.currentMonth();
    const rows = await this.db()('mkt_budgets')
      .withSchema(APP)
      .where({ period_month: `${period}-01` })
      .whereIn('channel', ['all', channel])
      .select<{ channel: string; limit_amount: string }[]>(
        'channel',
        'limit_amount',
      );
    let best: Decimal | null = null;

    for (const r of rows) {
      const left = new Decimal(r.limit_amount).minus(
        await this.spent(period, r.channel as 'all' | MessageChannel),
      );

      if (best === null || left.lt(best)) best = left;
    }

    return best;
  }

  /* BR-MKT-04: refuse before sending anything */
  async assertCanSpend(
    channel: MessageChannel,
    estimated: string,
  ): Promise<void> {
    const left = await this.remaining(channel);

    if (left !== null && new Decimal(estimated).gt(left)) {
      throw new UnprocessableEntityException({
        code: 'BUDGET_EXCEEDED',
        message:
          'The estimated cost is more than the remaining marketing budget.',
        remaining: left.toFixed(4),
        estimated,
      });
    }
  }

  async spendReport(query: SpendReportQueryDto) {
    const result: unknown = await this.db().raw(
      `SELECT channel,
              count(*)::int AS messages,
              COALESCE(sum(cost_amount), 0)::numeric(18,4)::text AS cost
         FROM ${APP}.mkt_messages
        WHERE status IN ('sent','delivered')
          AND (?::timestamptz IS NULL OR sent_at >= ?::timestamptz)
          AND (?::timestamptz IS NULL OR sent_at < ?::timestamptz)
        GROUP BY channel ORDER BY channel`,
      [
        query.from ?? null,
        query.from ?? null,
        query.to ?? null,
        query.to ?? null,
      ],
    );

    return {
      rows: rowsOf<{ channel: string; messages: number; cost: string }>(result),
    };
  }
}
