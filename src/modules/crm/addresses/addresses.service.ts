import { Injectable, NotFoundException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type { CreateAddressDto, UpdateAddressDto } from '../dto/crm-extra.dto';

const APP = 'app';

export interface AddressRow {
  id: string;
  customer_id: string;
  label: string;
  line1: string;
  line2: string | null;
  city: string | null;
  area: string | null;
  building: string | null;
  notes: string | null;
  latitude: string | null;
  longitude: string | null;
  is_default: boolean;
  created_at: Date;
  updated_at: Date | null;
}

/* FR-CRM addresses (decision C6): the customer's delivery / contact addresses. */
@Injectable()
export class AddressesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async assertCustomer(customerId: string): Promise<void> {
    const row = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<{ id: string; anonymized_at: Date | null }[]>(
        'id',
        'anonymized_at',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }
  }

  async list(customerId: string): Promise<AddressRow[]> {
    await this.assertCustomer(customerId);

    return this.db()('crm_customer_addresses')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .select<AddressRow[]>('*')
      .orderBy([
        { column: 'is_default', order: 'desc' },
        { column: 'created_at', order: 'asc' },
      ]);
  }

  async create(
    customerId: string,
    dto: CreateAddressDto,
    user: AuthenticatedUserContext,
  ): Promise<AddressRow> {
    await this.assertCustomer(customerId);

    return this.db().transaction(async (trx) => {
      const existing = await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .count<{ count: string }[]>('id as count');
      const makeDefault =
        dto.is_default === true || Number(existing[0].count) === 0;

      if (makeDefault) {
        await trx('crm_customer_addresses')
          .withSchema(APP)
          .where({ customer_id: customerId, is_default: true })
          .update({ is_default: false });
      }

      const [row] = await trx('crm_customer_addresses')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          label: dto.label ?? 'home',
          line1: dto.line1,
          line2: dto.line2 ?? null,
          city: dto.city ?? null,
          area: dto.area ?? null,
          building: dto.building ?? null,
          notes: dto.notes ?? null,
          latitude: dto.latitude ?? null,
          longitude: dto.longitude ?? null,
          is_default: makeDefault,
          created_by: user.claims.sub,
        })
        .returning<AddressRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_address',
          entityId: row.id,
          eventType: 'address_created',
          after: row,
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async update(
    customerId: string,
    addressId: string,
    dto: UpdateAddressDto,
    user: AuthenticatedUserContext,
  ): Promise<AddressRow> {
    return this.db().transaction(async (trx) => {
      const before = await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ id: addressId, customer_id: customerId })
        .forUpdate()
        .select<AddressRow[]>('*')
        .first();

      if (!before) {
        throw new NotFoundException({
          code: 'CRM_ADDRESS_NOT_FOUND',
          message: 'Address was not found.',
        });
      }

      const patch: Record<string, unknown> = {};
      for (const key of [
        'label',
        'line1',
        'line2',
        'city',
        'area',
        'building',
        'notes',
        'latitude',
        'longitude',
      ] as const) {
        if (dto[key] !== undefined) patch[key] = dto[key];
      }

      if (dto.is_default === true && !before.is_default) {
        await trx('crm_customer_addresses')
          .withSchema(APP)
          .where({ customer_id: customerId, is_default: true })
          .update({ is_default: false });
        patch.is_default = true;
      } else if (dto.is_default === false && before.is_default) {
        patch.is_default = false;
      }

      if (Object.keys(patch).length === 0) return before;

      const [row] = await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ id: addressId })
        .update({ ...patch, updated_at: trx.fn.now() })
        .returning<AddressRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_address',
          entityId: addressId,
          eventType: 'address_updated',
          before,
          after: row,
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async remove(
    customerId: string,
    addressId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      const before = await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ id: addressId, customer_id: customerId })
        .select<AddressRow[]>('*')
        .first();

      if (!before) {
        throw new NotFoundException({
          code: 'CRM_ADDRESS_NOT_FOUND',
          message: 'Address was not found.',
        });
      }

      await trx('crm_customer_addresses')
        .withSchema(APP)
        .where({ id: addressId })
        .delete();

      /* the oldest remaining address becomes the default */
      if (before.is_default) {
        const next = await trx('crm_customer_addresses')
          .withSchema(APP)
          .where({ customer_id: customerId })
          .orderBy('created_at', 'asc')
          .select<{ id: string }[]>('id')
          .first();

        if (next) {
          await trx('crm_customer_addresses')
            .withSchema(APP)
            .where({ id: next.id })
            .update({ is_default: true });
        }
      }

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_address',
          entityId: addressId,
          eventType: 'address_removed',
          before,
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });
  }
}
