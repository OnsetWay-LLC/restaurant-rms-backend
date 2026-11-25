import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import type {
  CreateOccasionDto,
  UpcomingOccasionsQueryDto,
} from '../dto/crm-extra.dto';

const APP = 'app';

export interface OccasionRow {
  id: string;
  customer_id: string;
  occasion_type: string;
  label: string | null;
  month: number;
  day: number;
  year: number | null;
  created_at: Date;
}

/*
 * FR-CRM-006 — birthdays and other occasions: month and day are required,
 * the year is optional. The CRM only reports who is coming up; it sends
 * nothing (sending belongs to the marketing module).
 */
@Injectable()
export class OccasionsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async list(customerId: string): Promise<OccasionRow[]> {
    await this.assertCustomer(customerId);

    return this.db()('crm_customer_occasions')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .select<OccasionRow[]>('*')
      .orderBy([
        { column: 'month', order: 'asc' },
        { column: 'day', order: 'asc' },
      ]);
  }

  private async assertCustomer(customerId: string): Promise<void> {
    const row = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<{ id: string }[]>('id')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }
  }

  async create(
    customerId: string,
    dto: CreateOccasionDto,
    user: AuthenticatedUserContext,
  ): Promise<OccasionRow> {
    await this.assertCustomer(customerId);

    /* reject a day that never exists in that month (e.g. 31 April) */
    const maxDay = new Date(Date.UTC(2024, dto.month, 0)).getUTCDate();
    if (dto.day > maxDay) {
      throw new UnprocessableEntityException({
        code: 'CRM_OCCASION_DATE_INVALID',
        message: 'The day does not exist in that month.',
      });
    }

    const [row] = await this.db()('crm_customer_occasions')
      .withSchema(APP)
      .insert({
        customer_id: customerId,
        occasion_type: dto.occasion_type,
        label: dto.label ?? null,
        month: dto.month,
        day: dto.day,
        year: dto.year ?? null,
        created_by: user.claims.sub,
      })
      .returning<OccasionRow[]>('*');

    return row;
  }

  async remove(customerId: string, occasionId: string): Promise<void> {
    const count = await this.db()('crm_customer_occasions')
      .withSchema(APP)
      .where({ id: occasionId, customer_id: customerId })
      .delete();

    if (count === 0) {
      throw new NotFoundException({
        code: 'CRM_OCCASION_NOT_FOUND',
        message: 'Occasion was not found.',
      });
    }
  }

  /* everyone whose occasion falls in the next N days (default 7) */
  async upcoming(query: UpcomingOccasionsQueryDto) {
    const days = query.days ?? 7;
    const tz = (await this.restaurant.getProfile()).timezone;
    const result = await this.db().raw<{ rows: Record<string, unknown>[] }>(
      `
      WITH today AS (SELECT (now() AT TIME ZONE ?)::date AS d),
      cand AS (
        SELECT o.*, c.name AS customer_name, c.phone AS customer_phone,
               t.d AS today,
               make_date(
                 extract(year FROM t.d)::int, o.month,
                 LEAST(o.day, extract(day FROM
                   (make_date(extract(year FROM t.d)::int, o.month, 1)
                     + interval '1 month - 1 day'))::int)
               ) AS this_year
          FROM ${APP}.crm_customer_occasions o
          JOIN ${APP}.crm_customers c ON c.id = o.customer_id
          CROSS JOIN today t
         WHERE c.anonymized_at IS NULL AND c.merged_into IS NULL
           AND (?::text IS NULL OR o.occasion_type = ?)
      ),
      nxt AS (
        SELECT cand.*,
               CASE WHEN this_year >= today THEN this_year
                    ELSE (this_year + interval '1 year')::date END AS next_date
          FROM cand
      )
      SELECT id, customer_id, customer_name, customer_phone, occasion_type,
             label, month, day, year, next_date::text AS next_date,
             (next_date - today)::int AS days_until
        FROM nxt
       WHERE (next_date - today) <= ?
       ORDER BY next_date, customer_name
      `,
      [tz, query.occasion_type ?? null, query.occasion_type ?? null, days],
    );

    return { days, items: result.rows };
  }
}
