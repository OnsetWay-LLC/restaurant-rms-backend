import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { SalAuditService } from '../common/sal-audit.service';
import { conflict, notFound, unprocessable } from '../common/sal-errors';
import { s4 } from '../common/sal-money';
import { SalNumbersService } from '../common/sal-numbers.service';
import { APP } from '../sales.constants';
import type { CounterKey, ResetFrequency } from '../sales.constants';

import type { UpsertVoucherTypeDto } from './vouchers.dto';

export interface VoucherTypeRow {
  id: string;
  code: string;
  name: string;
  direction: 'receipt' | 'payment';
  numbering_prefix: string;
  reset_frequency: ResetFrequency;
  auto_approve_max_amount: string;
  counter_mapping_key: CounterKey;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

/*
 * FR-SAL-006 — voucher types and their numbering. A change applies to the
 * vouchers of the future only; a type that was used is deactivated, never
 * deleted.
 */
@Injectable()
export class VoucherTypesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numbers: SalNumbersService,
    private readonly audit: SalAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async list(
    direction?: string,
    activeOnly?: boolean,
  ): Promise<VoucherTypeRow[]> {
    const query = this.db()('sal_voucher_types').withSchema(APP);

    if (direction) query.where({ direction });
    if (activeOnly) query.where({ is_active: true });

    return query.orderBy('code', 'asc').select<VoucherTypeRow[]>('*');
  }

  async upsert(
    dto: UpsertVoucherTypeDto,
    user: AuthenticatedUserContext,
  ): Promise<VoucherTypeRow> {
    if (
      dto.direction === 'receipt' &&
      dto.counter_mapping_key === 'discount_promotions'
    ) {
      throw unprocessable(
        'SAL_VOUCHER_TYPE_INVALID',
        'A receipt cannot be posted against the discount account.',
      );
    }

    return this.db().transaction(async (trx) => {
      const existing = await trx('sal_voucher_types')
        .withSchema(APP)
        .where({ code: dto.code })
        .forUpdate()
        .select<VoucherTypeRow[]>('*')
        .first();

      if (existing && existing.direction !== dto.direction) {
        throw conflict(
          'SAL_VOUCHER_TYPE_DIRECTION_LOCKED',
          'The direction of an existing voucher type cannot change.',
        );
      }

      if (
        existing &&
        existing.counter_mapping_key !== dto.counter_mapping_key
      ) {
        const used = await this.isUsed(trx, existing);

        if (used) {
          throw conflict(
            'SAL_VOUCHER_TYPE_IN_USE',
            'The account of a used voucher type cannot change; create a new type.',
          );
        }
      }

      const values = {
        name: dto.name.trim(),
        direction: dto.direction,
        numbering_prefix: dto.numbering_prefix,
        reset_frequency: dto.reset_frequency,
        auto_approve_max_amount: s4(dto.auto_approve_max_amount),
        counter_mapping_key: dto.counter_mapping_key,
        is_active: dto.is_active ?? true,
      };
      let row: VoucherTypeRow;

      if (existing) {
        [row] = await trx('sal_voucher_types')
          .withSchema(APP)
          .where({ id: existing.id })
          .update({ ...values, updated_at: trx.fn.now() })
          .returning<VoucherTypeRow[]>('*');
      } else {
        [row] = await trx('sal_voucher_types')
          .withSchema(APP)
          .insert({ code: dto.code, ...values })
          .returning<VoucherTypeRow[]>('*');
      }

      await this.audit.record(
        {
          customerId: null,
          entityType: 'sal_voucher_type',
          entityId: row.id,
          eventType: existing ? 'voucher_type_changed' : 'voucher_type_created',
          before: existing
            ? {
                prefix: existing.numbering_prefix,
                reset: existing.reset_frequency,
                auto: existing.auto_approve_max_amount,
                active: existing.is_active,
              }
            : undefined,
          after: {
            prefix: row.numbering_prefix,
            reset: row.reset_frequency,
            auto: row.auto_approve_max_amount,
            active: row.is_active,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  private async isUsed(
    trx: Knex.Transaction,
    type: VoucherTypeRow,
  ): Promise<boolean> {
    const table =
      type.direction === 'receipt'
        ? 'sal_receipt_vouchers'
        : 'sal_payment_vouchers';
    const found = await trx(table)
      .withSchema(APP)
      .where({ voucher_type_id: type.id })
      .select<{ id: string }[]>('id')
      .first();

    return !!found;
  }

  async requireActive(
    db: Knex | Knex.Transaction,
    code: string,
    direction: 'receipt' | 'payment',
  ): Promise<VoucherTypeRow> {
    const row = await db('sal_voucher_types')
      .withSchema(APP)
      .where({ code })
      .select<VoucherTypeRow[]>('*')
      .first();

    if (!row)
      throw notFound(
        'SAL_VOUCHER_TYPE_NOT_FOUND',
        'Voucher type was not found.',
      );

    if (row.direction !== direction) {
      throw unprocessable(
        'SAL_VOUCHER_TYPE_DIRECTION',
        `This voucher type is not a ${direction} type.`,
      );
    }

    if (!row.is_active) {
      throw unprocessable(
        'SAL_VOUCHER_TYPE_INACTIVE',
        'This voucher type is not active.',
      );
    }

    return row;
  }

  async byId(db: Knex | Knex.Transaction, id: string): Promise<VoucherTypeRow> {
    const row = await db('sal_voucher_types')
      .withSchema(APP)
      .where({ id })
      .select<VoucherTypeRow[]>('*')
      .first();

    if (!row)
      throw notFound(
        'SAL_VOUCHER_TYPE_NOT_FOUND',
        'Voucher type was not found.',
      );

    return row;
  }

  /* BR-SAL-06: gapless per (type, branch, period) */
  nextNumber(
    trx: Knex.Transaction,
    type: VoucherTypeRow,
    branchId: string,
    date: string,
  ): Promise<string> {
    return this.numbers.next(trx, {
      series: `VT:${type.code}`,
      prefix: type.numbering_prefix,
      frequency: type.reset_frequency,
      branchId,
      date,
    });
  }
}
