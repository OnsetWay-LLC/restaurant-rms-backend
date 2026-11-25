import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import type {
  CreateSegmentDto,
  SegmentMembersQueryDto,
  SegmentRulesDto,
  UpdateSegmentDto,
} from '../dto/crm-extra.dto';

const APP = 'app';

export interface SegmentRow {
  id: string;
  name: string;
  description: string | null;
  rules: SegmentRulesDto;
  is_active: boolean;
  last_count: number | null;
  last_count_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

/*
 * FR-CRM-001 — manual segments: the marketing manager sets rules (spend,
 * visits, branch, recency, health, VIP tier, allergy) and sees the count
 * before saving. The automatic segments are the health statuses.
 */
@Injectable()
export class SegmentsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private matching(rules: SegmentRulesDto): Knex.QueryBuilder {
    const q = this.db()('crm_customers as c')
      .withSchema(APP)
      .whereNull('c.anonymized_at')
      .whereNull('c.merged_into');

    if (rules.min_spend !== undefined)
      q.where('c.lifetime_spend', '>=', rules.min_spend);
    if (rules.max_spend !== undefined)
      q.where('c.lifetime_spend', '<=', rules.max_spend);
    if (rules.min_visits !== undefined)
      q.where('c.lifetime_orders', '>=', rules.min_visits);
    if (rules.max_visits !== undefined)
      q.where('c.lifetime_orders', '<=', rules.max_visits);

    if (rules.branch_id) {
      q.whereExists(
        this.db()('crm_customer_visits as v')
          .withSchema(APP)
          .select(this.db().raw('1'))
          .whereRaw('v.customer_id = c.id')
          .andWhere('v.branch_id', rules.branch_id)
          .andWhere('v.is_voided', false),
      );
    }

    if (rules.last_order_older_than_days !== undefined) {
      q.whereNotNull('c.last_order_at').whereRaw(
        `c.last_order_at < now() - make_interval(days => ?)`,
        [rules.last_order_older_than_days],
      );
    }

    if (rules.last_order_within_days !== undefined) {
      q.whereRaw(`c.last_order_at >= now() - make_interval(days => ?)`, [
        rules.last_order_within_days,
      ]);
    }

    if (rules.health?.length) q.whereIn('c.segment_code', rules.health);

    if (rules.vip_tier_ids?.length) {
      q.whereExists(
        this.db()('crm_customer_vip_status as vs')
          .withSchema(APP)
          .select(this.db().raw('1'))
          .whereRaw('vs.customer_id = c.id')
          .whereIn('vs.tier_id', rules.vip_tier_ids),
      );
    }

    if (rules.has_allergy !== undefined) {
      const sub = this.db()('crm_customer_preferences as p')
        .withSchema(APP)
        .select(this.db().raw('1'))
        .whereRaw('p.customer_id = c.id')
        .andWhere('p.preference_type', 'allergy');

      if (rules.has_allergy) q.whereExists(sub);
      else q.whereNotExists(sub);
    }

    return q;
  }

  async preview(rules: SegmentRulesDto) {
    const counted: { count: string }[] =
      await this.matching(rules).count<{ count: string }[]>('c.id as count');
    const count = counted[0]?.count ?? '0';
    const sample = (await this.matching(rules)
      .select(
        'c.id',
        'c.name',
        'c.phone',
        'c.lifetime_spend',
        'c.lifetime_orders',
      )
      .orderBy('c.lifetime_spend', 'desc')
      .limit(10)) as Record<string, unknown>[];

    return { count: Number(count), sample };
  }

  async list() {
    const items = await this.db()('crm_segments')
      .withSchema(APP)
      .select<SegmentRow[]>('*')
      .orderBy('name', 'asc');

    return { items };
  }

  async get(id: string): Promise<SegmentRow> {
    const row = await this.db()('crm_segments')
      .withSchema(APP)
      .where({ id })
      .select<SegmentRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_SEGMENT_NOT_FOUND',
        message: 'Segment was not found.',
      });
    }

    return row;
  }

  private async assertNameFree(name: string, exceptId?: string) {
    const q = this.db()('crm_segments')
      .withSchema(APP)
      .whereRaw('lower(name) = lower(?)', [name]);

    if (exceptId) q.whereNot('id', exceptId);

    if (await q.select<{ id: string }[]>('id').first()) {
      throw new ConflictException({
        code: 'CRM_SEGMENT_NAME_EXISTS',
        message: 'A segment with this name already exists.',
      });
    }
  }

  async create(dto: CreateSegmentDto, user: AuthenticatedUserContext) {
    await this.assertNameFree(dto.name);

    const preview = await this.preview(dto.rules);
    const [row] = await this.db()('crm_segments')
      .withSchema(APP)
      .insert({
        name: dto.name,
        description: dto.description ?? null,
        rules: JSON.stringify(dto.rules),
        last_count: preview.count,
        last_count_at: this.db().fn.now(),
        created_by: user.claims.sub,
      })
      .returning<SegmentRow[]>('*');

    return row;
  }

  async update(id: string, dto: UpdateSegmentDto) {
    const before = await this.get(id);

    if (dto.name !== undefined) await this.assertNameFree(dto.name, id);

    const patch: Record<string, unknown> = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.description !== undefined) patch.description = dto.description;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;
    if (dto.rules !== undefined) {
      patch.rules = JSON.stringify(dto.rules);
      const preview = await this.preview(dto.rules);
      patch.last_count = preview.count;
      patch.last_count_at = this.db().fn.now();
    }

    if (Object.keys(patch).length === 0) return before;

    await this.db()('crm_segments')
      .withSchema(APP)
      .where({ id })
      .update({ ...patch, updated_at: this.db().fn.now() });

    return this.get(id);
  }

  async remove(id: string) {
    await this.get(id);
    await this.db()('crm_segments').withSchema(APP).where({ id }).delete();
  }

  async members(id: string, query: SegmentMembersQueryDto) {
    const segment = await this.get(id);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const counted: { count: string }[] = await this.matching(
      segment.rules,
    ).count<{ count: string }[]>('c.id as count');
    const count = counted[0]?.count ?? '0';
    const items = (await this.matching(segment.rules)
      .select(
        'c.id',
        'c.name',
        'c.phone',
        'c.email',
        'c.lifetime_spend',
        'c.lifetime_orders',
        'c.last_order_at',
        'c.segment_code',
      )
      .orderBy('c.name', 'asc')
      .limit(limit)
      .offset((page - 1) * limit)) as Record<string, unknown>[];

    await this.db()('crm_segments')
      .withSchema(APP)
      .where({ id })
      .update({ last_count: Number(count), last_count_at: this.db().fn.now() });

    return { segment_id: id, items, total: Number(count), page, limit };
  }
}
