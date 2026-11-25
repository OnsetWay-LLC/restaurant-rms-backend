import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';

import type {
  CreateHandoverDto,
  LinkDepositDto,
  ListHandoversQueryDto,
} from './dto/ses-day.dto';
import { audit, isUniqueViolation } from './ses-common';
import type { BusinessDayRow } from './ses-day.service';

const APP = 'app';

export interface HandoverRow {
  id: string;
  branch_id: string;
  cash_session_id: string | null;
  business_day_id: string | null;
  handed_by: string;
  received_by: string;
  counted_amount: string;
  amount: string;
  difference_reason: string | null;
  currency_code: string;
  handover_at: Date;
  status: string;
  bank_deposit_id: string | null;
  deposited_at: Date | null;
}

interface SessionLite {
  id: string;
  branch_id: string;
  status: string;
  shift_id: string;
  currency_code: string;
}

/* FR-SES-015 — cash handover to the treasurer and the deposit link. */
@Injectable()
export class SesHandoverService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async create(
    dto: CreateHandoverDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<HandoverRow> {
    if (Boolean(dto.cash_session_id) === Boolean(dto.business_day_id)) {
      throw new UnprocessableEntityException({
        code: 'SES_HANDOVER_SOURCE_INVALID',
        message: 'Send either cash_session_id or business_day_id.',
      });
    }

    if (dto.received_by === user.claims.sub) {
      throw new UnprocessableEntityException({
        code: 'SES_HANDOVER_SAME_USER',
        message: 'The receiver must be someone else.',
      });
    }

    const receiver = await this.db()('sec_users')
      .withSchema(APP)
      .where({ id: dto.received_by, status: 'active' })
      .select<{ id: string }[]>('id')
      .first();

    if (!receiver) {
      throw new UnprocessableEntityException({
        code: 'SES_HANDOVER_RECEIVER_INVALID',
        message: 'The receiver is not an active user.',
      });
    }

    try {
      return await this.db().transaction(async (trx) => {
        let branchId: string;
        let counted: string;
        let currency: string;
        const source: {
          cash_session_id: string | null;
          business_day_id: string | null;
        } = {
          cash_session_id: null,
          business_day_id: null,
        };

        if (dto.cash_session_id) {
          const session = await trx('ses_cash_sessions')
            .withSchema(APP)
            .where({ id: dto.cash_session_id })
            .forUpdate()
            .select<SessionLite[]>(
              'id',
              'branch_id',
              'status',
              'shift_id',
              'currency_code',
            )
            .first();

          if (!session) {
            throw new NotFoundException({
              code: 'SES_SESSION_NOT_FOUND',
              message: 'Cash session was not found.',
            });
          }

          assertBranchInScope(scope, session.branch_id);

          if (!['closed', 'reconciled'].includes(session.status)) {
            throw new ConflictException({
              code: 'SES_SESSION_NOT_CLOSED',
              message: 'Only a closed cash session can be handed over.',
            });
          }

          /* its whole day may already have been handed over as one amount */
          const dayHandover = await trx.raw<{ rows: { id: string }[] }>(
            `SELECT h.id
               FROM ${APP}.ses_cash_handovers h
               JOIN ${APP}.ses_business_days d ON d.id = h.business_day_id
               JOIN ${APP}.ses_shifts s ON s.branch_id = d.branch_id AND s.business_date = d.business_date
              WHERE s.id = ?`,
            [session.shift_id],
          );

          if (dayHandover.rows.length > 0) {
            throw new ConflictException({
              code: 'SES_HANDOVER_ALREADY_EXISTS',
              message: 'The whole day was already handed over.',
            });
          }

          const count = await trx('ses_blind_counts')
            .withSchema(APP)
            .where({ cash_session_id: session.id })
            .select<{ counted_total: string }[]>('counted_total')
            .first();

          if (!count) {
            throw new ConflictException({
              code: 'SES_SESSION_NOT_COUNTED',
              message: 'The cash session has no count.',
            });
          }

          branchId = session.branch_id;
          counted = count.counted_total;
          currency = session.currency_code;
          source.cash_session_id = session.id;
        } else {
          const day = await trx('ses_business_days')
            .withSchema(APP)
            .where({ id: dto.business_day_id })
            .forUpdate()
            .select<BusinessDayRow[]>('*')
            .first();

          if (!day) {
            throw new NotFoundException({
              code: 'SES_BUSINESS_DAY_NOT_FOUND',
              message: 'Business day was not found.',
            });
          }

          assertBranchInScope(scope, day.branch_id);

          const sessionHandover = await trx.raw<{ rows: { id: string }[] }>(
            `SELECT h.id
               FROM ${APP}.ses_cash_handovers h
               JOIN ${APP}.ses_cash_sessions cs ON cs.id = h.cash_session_id
               JOIN ${APP}.ses_shifts s ON s.id = cs.shift_id
              WHERE s.branch_id = ? AND s.business_date = ?`,
            [day.branch_id, day.business_date],
          );

          if (sessionHandover.rows.length > 0) {
            throw new ConflictException({
              code: 'SES_HANDOVER_ALREADY_EXISTS',
              message: 'Some sessions of this day were already handed over.',
            });
          }

          const total = await trx.raw<{ rows: { total: string }[] }>(
            `SELECT COALESCE(SUM(bc.counted_total), 0)::text AS total
               FROM ${APP}.ses_blind_counts bc
               JOIN ${APP}.ses_cash_sessions cs ON cs.id = bc.cash_session_id
               JOIN ${APP}.ses_shifts s ON s.id = cs.shift_id
              WHERE s.branch_id = ? AND s.business_date = ?`,
            [day.branch_id, day.business_date],
          );

          const profile = await this.restaurant.getProfile();
          branchId = day.branch_id;
          counted = total.rows[0].total;
          currency = profile.currency_code;
          source.business_day_id = day.id;
        }

        const amount = dto.amount ?? Number(counted);
        const differs = await trx.raw<{ rows: { differs: boolean }[] }>(
          `SELECT (?::numeric <> ?::numeric) AS differs`,
          [amount, counted],
        );

        if (differs.rows[0].differs && !dto.difference_reason?.trim()) {
          throw new UnprocessableEntityException({
            code: 'SES_HANDOVER_REASON_REQUIRED',
            message: 'The amount differs from the counted amount; explain why.',
            counted_amount: counted,
          });
        }

        const [row] = await trx('ses_cash_handovers')
          .withSchema(APP)
          .insert({
            branch_id: branchId,
            ...source,
            handed_by: user.claims.sub,
            received_by: dto.received_by,
            counted_amount: counted,
            amount,
            difference_reason: dto.difference_reason?.trim() ?? null,
            currency_code: currency,
          })
          .returning<HandoverRow[]>('*');

        await audit(trx, {
          branchId,
          entityType: 'cash_handover',
          entityId: row.id,
          eventType: 'ses.handover.created',
          details: { amount, counted, received_by: dto.received_by },
          actorUserId: user.claims.sub,
        });

        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'SES_HANDOVER_ALREADY_EXISTS',
          message: 'This source was already handed over.',
        });
      }

      throw error;
    }
  }

  async linkDeposit(
    id: string,
    dto: LinkDepositDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<HandoverRow> {
    return this.db().transaction(async (trx) => {
      const handover = await trx('ses_cash_handovers')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<HandoverRow[]>('*')
        .first();

      if (!handover) {
        throw new NotFoundException({
          code: 'SES_HANDOVER_NOT_FOUND',
          message: 'Cash handover was not found.',
        });
      }

      assertBranchInScope(scope, handover.branch_id);

      if (handover.status === 'deposited') {
        throw new ConflictException({
          code: 'SES_HANDOVER_ALREADY_DEPOSITED',
          message: 'This handover is already linked to a bank deposit.',
        });
      }

      /* P1: the bank deposit must exist (and not be voided) */
      const deposit = await trx('bnk_cash_deposits')
        .withSchema(APP)
        .where({ id: dto.bank_deposit_id })
        .select<{ id: string; status: string }[]>('id', 'status')
        .first();

      if (!deposit) {
        throw new UnprocessableEntityException({
          code: 'SES_BANK_DEPOSIT_NOT_FOUND',
          message: 'The bank deposit was not found.',
        });
      }

      if (deposit.status === 'voided') {
        throw new UnprocessableEntityException({
          code: 'SES_BANK_DEPOSIT_VOIDED',
          message: 'The bank deposit is voided and cannot be linked.',
        });
      }

      const [row] = await trx('ses_cash_handovers')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'deposited',
          bank_deposit_id: dto.bank_deposit_id,
          deposited_at: trx.fn.now(),
          deposit_linked_by: user.claims.sub,
        })
        .returning<HandoverRow[]>('*');

      await audit(trx, {
        branchId: handover.branch_id,
        entityType: 'cash_handover',
        entityId: id,
        eventType: 'ses.handover.deposit_linked',
        details: { bank_deposit_id: dto.bank_deposit_id },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  async list(query: ListHandoversQueryDto, scope: DataScope) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    const build = () => {
      const q = this.db()('ses_cash_handovers').withSchema(APP);

      if (query.branch_id) q.where('branch_id', query.branch_id);
      if (query.status) q.where('status', query.status);
      applyBranchScope(q, 'branch_id', scope);

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select<HandoverRow[]>('*')
        .orderBy('handover_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }
}
