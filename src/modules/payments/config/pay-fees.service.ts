import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { DatabaseService } from '../../../database/database.service';
import type { FeeScheduleDto } from '../dto/pay.dto';
import { APP } from '../payments.constants';
import { ProviderRegistryService } from '../providers/provider-registry.service';

export interface FeeScheduleRow {
  id: string;
  provider_code: string;
  method_type: string;
  currency: string | null;
  percent: string;
  fixed_amount: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

/* FR-PAY-015 / BR-PAY-11: fee % + fixed per provider / method; an estimate until the provider reports the real fee */
@Injectable()
export class PayFeesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: ProviderRegistryService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async list(): Promise<{ items: FeeScheduleRow[] }> {
    const items = await this.db()('pay_fee_schedules')
      .withSchema(APP)
      .orderBy(['provider_code', 'method_type'])
      .select<FeeScheduleRow[]>('*');

    return { items };
  }

  async upsert(dto: FeeScheduleDto, userId: string): Promise<FeeScheduleRow> {
    if (!this.registry.has(dto.provider_code)) {
      throw new UnprocessableEntityException({
        code: 'PAY_PROVIDER_NOT_INSTALLED',
        message: `Payment provider "${dto.provider_code}" is not installed.`,
      });
    }

    const methodType = dto.method_type ?? 'card';
    const currency = dto.currency ? dto.currency.toUpperCase() : null;
    const existing = await this.db()('pay_fee_schedules')
      .withSchema(APP)
      .where({ provider_code: dto.provider_code, method_type: methodType })
      .andWhere((q) => {
        if (currency) void q.where({ currency });
        else void q.whereNull('currency');
      })
      .select<FeeScheduleRow[]>('*')
      .first();
    const values = {
      percent: dto.percent,
      fixed_amount: dto.fixed_amount ?? '0',
      is_active: dto.is_active ?? true,
      updated_at: new Date(),
    };

    if (existing) {
      const [row] = await this.db()('pay_fee_schedules')
        .withSchema(APP)
        .where({ id: existing.id })
        .update(values)
        .returning<FeeScheduleRow[]>('*');

      return row;
    }

    const [row] = await this.db()('pay_fee_schedules')
      .withSchema(APP)
      .insert({
        provider_code: dto.provider_code,
        method_type: methodType,
        currency,
        created_by: userId,
        ...values,
      })
      .returning<FeeScheduleRow[]>('*');

    return row;
  }

  async remove(id: string): Promise<void> {
    const count = await this.db()('pay_fee_schedules')
      .withSchema(APP)
      .where({ id })
      .del();

    if (count === 0) {
      throw new NotFoundException({
        code: 'PAY_FEE_NOT_FOUND',
        message: 'Fee schedule was not found.',
      });
    }
  }

  /* null when no active schedule applies */
  async estimate(
    providerCode: string,
    currency: string,
    amount: string,
    methodType = 'card',
  ): Promise<string | null> {
    const rows = await this.db()('pay_fee_schedules')
      .withSchema(APP)
      .where({
        provider_code: providerCode,
        method_type: methodType,
        is_active: true,
      })
      .andWhere((q) => {
        void q.where({ currency }).orWhereNull('currency');
      })
      .select<FeeScheduleRow[]>('*');
    const row = rows.find((r) => r.currency === currency) ?? rows[0];

    if (!row) return null;

    return new Decimal(amount)
      .times(row.percent)
      .div(100)
      .plus(row.fixed_amount)
      .toDecimalPlaces(4)
      .toFixed(4);
  }
}
