import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { writeAudit } from '../common/loyalty-util';
import type {
  CreateBonusRuleDto,
  UpdateBonusRuleDto,
} from '../dto/loyalty.dto';
import { PointsEngineService } from '../ledger/points-engine.service';
import { PointsLedgerService } from '../ledger/points-ledger.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { TxRow } from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

export interface BonusRuleRow {
  id: string;
  bonus_type: 'first_visit' | 'birthday' | 'profile_completion';
  points: number;
  is_active: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface ProfileRow {
  name: string | null;
  phone: string | null;
  email: string | null;
  dob: string | null;
}

/*
 * LOY — fixed bonuses: first visit, birthday, profile completion. Each is
 * granted once per its period; the tier multiplier never applies to them.
 */
@Injectable()
export class BonusService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly ledger: PointsLedgerService,
    private readonly engine: PointsEngineService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ---------------------------- rules CRUD -------------------------- */

  list(): Promise<BonusRuleRow[]> {
    return this.db()('loy_bonus_rules')
      .withSchema(APP)
      .orderBy('bonus_type', 'asc')
      .orderBy('created_at', 'desc')
      .select<BonusRuleRow[]>('*');
  }

  async create(
    dto: CreateBonusRuleDto,
    user: AuthenticatedUserContext,
  ): Promise<BonusRuleRow> {
    return this.db().transaction(async (trx) => {
      const exists = await trx('loy_bonus_rules')
        .withSchema(APP)
        .where({ bonus_type: dto.bonus_type, is_active: true })
        .select<{ id: string }[]>('id')
        .first();

      if (exists) {
        throw new ConflictException({
          code: 'LOY_BONUS_RULE_EXISTS',
          message:
            'An active rule already exists for this bonus. Edit it instead.',
          rule_id: exists.id,
        });
      }

      const [row] = await trx('loy_bonus_rules')
        .withSchema(APP)
        .insert({
          bonus_type: dto.bonus_type,
          points: dto.points,
          is_active: true,
          created_by: user.claims.sub,
        })
        .returning<BonusRuleRow[]>('*');

      await writeAudit(trx, {
        entityType: 'loy_bonus_rule',
        entityId: row.id,
        eventType: 'bonus_rule_created',
        after: { bonus_type: row.bonus_type, points: row.points },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  async update(
    id: string,
    dto: UpdateBonusRuleDto,
    user: AuthenticatedUserContext,
  ): Promise<BonusRuleRow> {
    return this.db().transaction(async (trx) => {
      const before = await trx('loy_bonus_rules')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<BonusRuleRow[]>('*')
        .first();

      if (!before) {
        throw new NotFoundException({
          code: 'LOY_BONUS_RULE_NOT_FOUND',
          message: 'Bonus rule was not found.',
        });
      }

      const patch: Record<string, unknown> = { updated_at: trx.fn.now() };

      if (dto.points !== undefined) patch.points = dto.points;
      if (dto.is_active !== undefined) patch.is_active = dto.is_active;

      if (dto.is_active === true && !before.is_active) {
        const other = await trx('loy_bonus_rules')
          .withSchema(APP)
          .where({ bonus_type: before.bonus_type, is_active: true })
          .select<{ id: string }[]>('id')
          .first();

        if (other) {
          throw new ConflictException({
            code: 'LOY_BONUS_RULE_EXISTS',
            message: 'Another rule of this bonus is active.',
            rule_id: other.id,
          });
        }
      }

      const [row] = await trx('loy_bonus_rules')
        .withSchema(APP)
        .where({ id })
        .update(patch)
        .returning<BonusRuleRow[]>('*');

      await writeAudit(trx, {
        entityType: 'loy_bonus_rule',
        entityId: id,
        eventType: 'bonus_rule_updated',
        before: { points: before.points, is_active: before.is_active },
        after: { points: row.points, is_active: row.is_active },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  /* --------------------------- granting ----------------------------- */

  /*
   * One bonus for one period ('once' or the year); true when granted. The
   * caller holds the customer lock and has checked the enrollment.
   */
  async grant(
    trx: Knex.Transaction,
    input: {
      customer_id: string;
      branch_id: string;
      bonus_type: BonusRuleRow['bonus_type'];
      period_key: string;
      user_id: string | null;
    },
  ): Promise<TxRow | null> {
    const rule = await trx('loy_bonus_rules')
      .withSchema(APP)
      .where({ bonus_type: input.bonus_type, is_active: true })
      .select<BonusRuleRow[]>('*')
      .first();

    if (!rule) return null;

    const inserted = await trx('loy_bonus_grants')
      .withSchema(APP)
      .insert({
        rule_id: rule.id,
        customer_id: input.customer_id,
        bonus_type: input.bonus_type,
        period_key: input.period_key,
        points: rule.points,
      })
      .onConflict(['customer_id', 'bonus_type', 'period_key'])
      .ignore()
      .returning<{ id: string }[]>('id');

    if (inserted.length === 0) return null;

    const settings = await this.settings.current(trx);
    const credited = await this.engine.credit(trx, {
      customer_id: input.customer_id,
      branch_id: input.branch_id,
      points: rule.points,
      kind: 'bonus',
      idempotency_key: `bonus:${input.bonus_type}:${input.customer_id}:${input.period_key}`,
      user_id: input.user_id,
      settings,
      reason: `Bonus: ${input.bonus_type}`,
      meta: { bonus_type: input.bonus_type, period: input.period_key },
      recover_debt: true,
    });

    await trx('loy_bonus_grants')
      .withSchema(APP)
      .where({ id: inserted[0].id })
      .update({ tx_id: credited.tx.id });

    return credited.tx;
  }

  async isProfileComplete(
    db: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<boolean> {
    const row = await db('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<ProfileRow[]>('name', 'phone', 'email', 'dob')
      .first();

    return Boolean(
      row && row.name?.trim() && row.phone && row.email?.trim() && row.dob,
    );
  }

  /* profile completion, right after enrollment or from the daily job */
  async grantProfileCompletion(
    trx: Knex.Transaction,
    customerId: string,
    branchId: string,
    userId: string | null,
  ): Promise<TxRow | null> {
    if (!(await this.isProfileComplete(trx, customerId))) return null;

    return this.grant(trx, {
      customer_id: customerId,
      branch_id: branchId,
      bonus_type: 'profile_completion',
      period_key: 'once',
      user_id: userId,
    });
  }

  /*
   * The branch a job-made bonus is booked in: where the customer came
   * last, otherwise the first branch where the program is on.
   */
  async defaultBranch(
    db: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<string | null> {
    const visit = await db('crm_customer_visits as v')
      .withSchema(APP)
      .join('loy_branch_programs as p', 'p.branch_id', 'v.branch_id')
      .where('v.customer_id', customerId)
      .andWhere('p.enabled', true)
      .orderBy('v.checked_in_at', 'desc')
      .select<{ branch_id: string }[]>('v.branch_id')
      .first();

    if (visit) return visit.branch_id;

    const program = await db('loy_branch_programs')
      .withSchema(APP)
      .where({ enabled: true })
      .orderBy('enabled_at', 'asc')
      .select<{ branch_id: string }[]>('branch_id')
      .first();

    return program?.branch_id ?? null;
  }

  /*
   * Birthday bonuses of the last 7 days (so a missed day is caught up);
   * once per year per customer. Returns how many were granted.
   */
  async runBirthdays(): Promise<number> {
    const rule = await this.db()('loy_bonus_rules')
      .withSchema(APP)
      .where({ bonus_type: 'birthday', is_active: true })
      .select<{ id: string }[]>('id')
      .first();

    if (!rule) return 0;

    const customers = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ loyalty_enrolled: true })
      .whereNull('anonymized_at')
      .whereNull('merged_into')
      .whereNotNull('dob')
      .select<{ id: string; dob: string }[]>('id', 'dob');
    const today = new Date();
    const days: { month: number; day: number; year: number }[] = [];

    for (let back = 0; back < 7; back += 1) {
      const d = new Date(
        Date.UTC(
          today.getUTCFullYear(),
          today.getUTCMonth(),
          today.getUTCDate() - back,
        ),
      );

      days.push({
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        year: d.getUTCFullYear(),
      });
    }

    let granted = 0;

    for (const customer of customers) {
      const dob = new Date(customer.dob);
      const month = dob.getUTCMonth() + 1;
      const day = dob.getUTCDate();
      const hit = days.find(
        (d) =>
          d.month === month &&
          (d.day === day || (month === 2 && day === 29 && d.day === 28)),
      );

      if (!hit) continue;

      const ok = await this.db().transaction(async (trx) => {
        const lite = await this.ledger.lockCustomer(trx, customer.id);

        if (!lite.loyalty_enrolled || lite.anonymized_at || lite.merged_into) {
          return false;
        }

        const branchId = await this.defaultBranch(trx, customer.id);

        if (!branchId) return false;

        const tx = await this.grant(trx, {
          customer_id: customer.id,
          branch_id: branchId,
          bonus_type: 'birthday',
          period_key: String(hit.year),
          user_id: null,
        });

        return tx !== null;
      });

      if (ok) granted += 1;
    }

    return granted;
  }

  /* profile completion for enrolled customers who finished their file later */
  async runProfileCompletion(): Promise<number> {
    const rule = await this.db()('loy_bonus_rules')
      .withSchema(APP)
      .where({ bonus_type: 'profile_completion', is_active: true })
      .select<{ id: string }[]>('id')
      .first();

    if (!rule) return 0;

    const candidates = await this.db()('crm_customers as c')
      .withSchema(APP)
      .where('c.loyalty_enrolled', true)
      .whereNull('c.anonymized_at')
      .whereNull('c.merged_into')
      .whereNotNull('c.email')
      .whereNotNull('c.dob')
      .whereNotExists(
        this.db()('loy_bonus_grants as g')
          .withSchema(APP)
          .whereRaw('g.customer_id = c.id')
          .andWhere('g.bonus_type', 'profile_completion')
          .select(this.db().raw('1')),
      )
      .select<{ id: string }[]>('c.id');
    let granted = 0;

    for (const customer of candidates) {
      const ok = await this.db().transaction(async (trx) => {
        const lite = await this.ledger.lockCustomer(trx, customer.id);

        if (!lite.loyalty_enrolled) return false;

        const branchId = await this.defaultBranch(trx, customer.id);

        if (!branchId) return false;

        const tx = await this.grantProfileCompletion(
          trx,
          customer.id,
          branchId,
          null,
        );

        return tx !== null;
      });

      if (ok) granted += 1;
    }

    return granted;
  }
}
