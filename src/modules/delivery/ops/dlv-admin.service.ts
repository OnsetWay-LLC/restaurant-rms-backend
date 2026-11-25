import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { first, many, S } from '../delivery.db';

import type {
  HolidayDto,
  ListTaxInvoicesQueryDto,
  SetTaxRoleDto,
  TaxInvoiceResultDto,
  UpdateOpsSettingsDto,
} from './dto/ops.dto';
import { fail, loadSettings, pageOf } from './ops.common';
import type { Page } from './ops.common';

@Injectable()
export class DlvAdminService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  settings() {
    return loadSettings(this.db);
  }

  async updateSettings(
    dto: UpdateOpsSettingsDto,
    user: AuthenticatedUserContext,
  ) {
    const patch: Record<string, unknown> = {
      ...dto,
      updated_by: user.claims.sub,
      updated_at: new Date(),
    };

    if (dto.weekend_days)
      patch.weekend_days = `{${dto.weekend_days.join(',')}}`;

    await this.db('dlv_ops_settings')
      .withSchema(S)
      .where({ id: 1 })
      .update(patch);

    return loadSettings(this.db);
  }

  holidays() {
    return many<Record<string, unknown>>(
      this.db
        .from(`${S}.dlv_holidays`)
        .select(this.db.raw('holiday_date::text AS holiday_date'), 'name')
        .orderBy('holiday_date'),
    );
  }

  async addHoliday(dto: HolidayDto) {
    await this.db('dlv_holidays')
      .withSchema(S)
      .insert(dto)
      .onConflict('holiday_date')
      .merge();

    return this.holidays();
  }

  async removeHoliday(date: string) {
    await this.db('dlv_holidays')
      .withSchema(S)
      .where({ holiday_date: date })
      .del();

    return this.holidays();
  }

  /* ------------------------------ tax role (BR-DLV-26/27) ----------------------------- */

  taxRoles(providerId: string) {
    return many<Record<string, unknown>>(
      this.db
        .from(`${S}.dlv_provider_tax_roles`)
        .select(
          'id',
          'provider_id',
          'country_code',
          'role',
          this.db.raw('effective_from::text AS effective_from'),
        )
        .where({ provider_id: providerId })
        .orderBy('effective_from', 'desc'),
    );
  }

  async setTaxRole(
    providerId: string,
    dto: SetTaxRoleDto,
    user: AuthenticatedUserContext,
  ) {
    const provider = await first<{ id: string }>(
      this.db.from(`${S}.dlv_providers`).select('id').where({ id: providerId }),
    );

    if (!provider)
      throw new NotFoundException({
        code: 'DLV_PROVIDER_NOT_FOUND',
        message: 'Provider was not found.',
      });

    const issued = await first<{ last: string | null }>(
      this.db
        .from(`${S}.dlv_tax_invoices as t`)
        .join(`${S}.dlv_platform_orders as o`, 'o.id', 't.platform_order_id')
        .where('t.provider_id', providerId)
        .whereNot('t.status', 'not_required')
        .select(this.db.raw('MAX(o.business_date)::text AS last')),
    );

    // the role never changes backwards: a period with issued invoices is untouched
    if (issued?.last && dto.effective_from <= issued.last) {
      throw new ConflictException({
        code: 'DLV_TAX_ROLE_RETROACTIVE',
        message:
          'The tax role cannot change for a period that already has invoices; use credit/debit notes.',
        last_invoiced_date: issued.last,
      });
    }

    await this.db('dlv_provider_tax_roles')
      .withSchema(S)
      .insert({
        provider_id: providerId,
        country_code: (dto.country_code ?? 'JO').toUpperCase(),
        role: dto.role,
        effective_from: dto.effective_from,
        created_by: user.claims.sub,
      });

    return this.taxRoles(providerId);
  }

  async taxInvoices(
    query: ListTaxInvoicesQueryDto,
  ): Promise<Page<Record<string, unknown>>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_tax_invoices`);

    if (query.provider_id) void base.where({ provider_id: query.provider_id });
    if (query.status) void base.whereIn('status', query.status.split(','));

    const total = await first<{ count: string }>(
      base.clone().count('id as count'),
    );
    const items = await many<Record<string, unknown>>(
      base
        .clone()
        .select('*')
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  /* the e-invoicing wiring (or a clerk) records what the authority answered */
  async taxInvoiceResult(id: string, dto: TaxInvoiceResultDto) {
    const row = await first<{ id: string; attempts: number }>(
      this.db
        .from(`${S}.dlv_tax_invoices`)
        .select('id', 'attempts')
        .where({ id }),
    );

    if (!row)
      throw new NotFoundException({
        code: 'DLV_TAX_INVOICE_NOT_FOUND',
        message: 'Tax invoice was not found.',
      });

    if (dto.status === 'rejected' && !dto.error)
      fail('DLV_TAX_ERROR_REQUIRED', 'Send the rejection reason in error.');

    await this.db('dlv_tax_invoices')
      .withSchema(S)
      .where({ id })
      .update({
        status: dto.status,
        document_ref: dto.document_ref ?? null,
        last_error: dto.error ?? null,
        attempts: row.attempts + 1,
        updated_at: new Date(),
      });

    return first<Record<string, unknown>>(
      this.db.from(`${S}.dlv_tax_invoices`).select('*').where({ id }),
    );
  }
}
