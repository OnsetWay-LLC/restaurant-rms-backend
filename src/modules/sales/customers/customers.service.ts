import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { SalAuditService } from '../common/sal-audit.service';
import {
  conflict,
  forbidden,
  notFound,
  unprocessable,
} from '../common/sal-errors';
import { s4 } from '../common/sal-money';
import { SalNumbersService } from '../common/sal-numbers.service';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { SalPermsService } from '../common/sal-perms.service';
import { SalSettingsService } from '../common/sal-settings.service';
import { APP, SERIES } from '../sales.constants';

import { SalCreditService } from './credit.service';
import type { CreditPosition, SalCustomerRow } from './credit.service';
import type {
  ContactDto,
  CreateSalCustomerDto,
  ListSalCustomersQueryDto,
  UpdateContactDto,
  UpdateSalCustomerDto,
} from './customers.dto';

export interface ContactRow {
  id: string;
  customer_id: string;
  full_name: string;
  role: string | null;
  phone: string | null;
  email: string | null;
  is_primary: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface CrmLite {
  id: string;
  name: string;
  phone: string;
  segment_code: string;
  lifetime_orders: number;
  lifetime_spend: string;
  last_order_at: Date | null;
  is_blacklisted: boolean;
  anonymized_at: Date | null;
  merged_into: string | null;
}

export interface SalCustomerView extends SalCustomerRow {
  contacts: ContactRow[];
  credit: CreditPosition;
  /* read-only data of the linked CRM customer (FR-SAL-001) */
  crm: CrmLite | null;
}

/*
 * FR-SAL-001 — corporate customer files. The customer is shared by all
 * branches. CRM keeps the individuals; a link to a CRM customer never
 * copies or merges data.
 */
@Injectable()
export class SalCustomersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly credit: SalCreditService,
    private readonly audit: SalAuditService,
    private readonly numbers: SalNumbersService,
    private readonly settings: SalSettingsService,
    private readonly perms: SalPermsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async list(
    query: ListSalCustomersQueryDto,
  ): Promise<PageResult<SalCustomerRow & { credit: CreditPosition }>> {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_customers').withSchema(APP);

    if (query.status) base.where({ status: query.status });
    if (query.customer_type) base.where({ customer_type: query.customer_type });
    if (query.sales_rep_user_id) {
      base.where({ sales_rep_user_id: query.sales_rep_user_id });
    }

    if (query.q) {
      const like = `%${query.q.trim().toLowerCase()}%`;

      base.andWhere((builder) => {
        void builder
          .whereRaw('lower(legal_name_ar) LIKE ?', [like])
          .orWhereRaw("lower(coalesce(legal_name_en, '')) LIKE ?", [like])
          .orWhereRaw("lower(coalesce(tax_registration_no, '')) LIKE ?", [like])
          .orWhereRaw('lower(customer_no) LIKE ?', [like]);
      });
    }

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const rows = await base
      .clone()
      .select<SalCustomerRow[]>('*')
      .orderBy('legal_name_ar', 'asc')
      .limit(limit)
      .offset((page - 1) * limit);
    const items: (SalCustomerRow & { credit: CreditPosition })[] = [];

    for (const row of rows) {
      items.push({
        ...row,
        credit: await this.credit.position(this.db(), row),
      });
    }

    return { items, total: Number(count), page, limit };
  }

  async get(id: string): Promise<SalCustomerView> {
    const customer = await this.credit.requireCustomer(this.db(), id);
    const [contacts, credit, crm] = await Promise.all([
      this.listContacts(id),
      this.credit.position(this.db(), customer),
      this.crmOf(this.db(), customer.linked_crm_customer_id),
    ]);

    return { ...customer, contacts, credit, crm };
  }

  private async crmOf(
    db: Knex | Knex.Transaction,
    crmId: string | null,
  ): Promise<CrmLite | null> {
    if (!crmId) return null;

    const row = await db('crm_customers')
      .withSchema(APP)
      .where({ id: crmId })
      .select<CrmLite[]>(
        'id',
        'name',
        'phone',
        'segment_code',
        'lifetime_orders',
        'lifetime_spend',
        'last_order_at',
        'is_blacklisted',
        'anonymized_at',
        'merged_into',
      )
      .first();

    return row ?? null;
  }

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreateSalCustomerDto,
    user: AuthenticatedUserContext,
  ): Promise<SalCustomerView> {
    const userId = user.claims.sub;

    if (dto.customer_type === 'company' && !dto.tax_registration_no?.trim()) {
      throw unprocessable(
        'SAL_TAX_NUMBER_REQUIRED',
        'A company needs a tax registration number.',
        { field: 'tax_registration_no' },
      );
    }

    if (
      dto.credit_limit !== undefined &&
      dto.credit_limit > 0 &&
      !this.perms.can(user, 'sal.credit_limit.manage', null)
    ) {
      throw forbidden(
        'PERMISSION_DENIED',
        'Setting a credit limit needs sal.credit_limit.manage.',
      );
    }

    const id = await this.db().transaction(async (trx) => {
      const settings = await this.settings.get(trx);

      if (settings.max_active_customers !== null) {
        const [{ count }] = await trx('sal_customers')
          .withSchema(APP)
          .where({ status: 'active' })
          .count<{ count: string }[]>('id as count');

        if (Number(count) >= settings.max_active_customers) {
          throw forbidden(
            'ENTITLEMENT_EXCEEDED',
            'The plan limit of active corporate customers was reached.',
          );
        }
      }

      const tax = dto.tax_registration_no?.trim() || null;

      if (dto.customer_type === 'company' && tax) {
        await this.assertTaxFree(trx, tax, null);
      }

      if (dto.linked_crm_customer_id) {
        await this.assertCrmLinkable(trx, dto.linked_crm_customer_id, null);
      }

      if (dto.house_account_enabled && !dto.linked_crm_customer_id) {
        throw unprocessable(
          'SAL_HOUSE_ACCOUNT_NEEDS_CRM_LINK',
          'A house account needs the customer to be linked to a CRM customer.',
        );
      }

      await this.assertUsers(trx, [
        dto.sales_rep_user_id,
        dto.collector_user_id,
      ]);
      await this.assertExemption(trx, dto.tax_exemption_id ?? null);

      const currency =
        dto.default_currency_code?.toUpperCase() ??
        (await this.baseCurrency(trx));
      const today = new Date().toISOString().slice(0, 10);
      const customerNo = await this.numbers.next(trx, {
        series: SERIES.customer.code,
        prefix: SERIES.customer.prefix,
        frequency: 'never',
        branchId: null,
        date: today,
      });
      const [row] = await trx('sal_customers')
        .withSchema(APP)
        .insert({
          customer_no: customerNo,
          customer_type: dto.customer_type,
          legal_name_ar: dto.legal_name_ar.trim(),
          legal_name_en: dto.legal_name_en?.trim() ?? null,
          tax_registration_no: tax,
          billing_address: dto.billing_address
            ? JSON.stringify(dto.billing_address)
            : null,
          shipping_address: dto.shipping_address
            ? JSON.stringify(dto.shipping_address)
            : null,
          payment_terms_days:
            dto.payment_terms_days ?? settings.default_payment_terms_days,
          default_currency_code: currency,
          credit_limit: s4(dto.credit_limit ?? 0),
          credit_warning_threshold_pct:
            dto.credit_warning_threshold_pct ??
            settings.credit_warning_threshold_pct,
          sales_rep_user_id: dto.sales_rep_user_id ?? null,
          collector_user_id: dto.collector_user_id ?? null,
          linked_crm_customer_id: dto.linked_crm_customer_id ?? null,
          house_account_enabled: dto.house_account_enabled ?? false,
          tax_exemption_id: dto.tax_exemption_id ?? null,
          created_by: userId,
        })
        .returning<SalCustomerRow[]>('*');

      if (dto.linked_crm_customer_id) {
        await this.setCrmBackLink(trx, dto.linked_crm_customer_id, row.id);
      }

      for (const [index, contact] of (dto.contacts ?? []).entries()) {
        await this.insertContact(trx, row.id, {
          ...contact,
          is_primary: contact.is_primary ?? index === 0,
        });
      }

      await this.audit.record(
        {
          customerId: row.id,
          entityType: 'sal_customer',
          entityId: row.id,
          eventType: 'customer_created',
          after: {
            customer_no: row.customer_no,
            type: row.customer_type,
            name: row.legal_name_ar,
            credit_limit: row.credit_limit,
          },
          actorUserId: userId,
        },
        trx,
      );

      return row.id;
    });

    return this.get(id);
  }

  /* ------------------------------ update -------------------------- */

  async update(
    id: string,
    dto: UpdateSalCustomerDto,
    user: AuthenticatedUserContext,
  ): Promise<SalCustomerView> {
    const userId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const before = await this.credit.requireCustomer(trx, id, true);
      const patch: Record<string, unknown> = {};

      if (dto.legal_name_ar !== undefined) {
        patch.legal_name_ar = dto.legal_name_ar.trim();
      }
      if (dto.legal_name_en !== undefined) {
        patch.legal_name_en = dto.legal_name_en.trim() || null;
      }
      if (dto.billing_address !== undefined) {
        patch.billing_address = JSON.stringify(dto.billing_address);
      }
      if (dto.shipping_address !== undefined) {
        patch.shipping_address = JSON.stringify(dto.shipping_address);
      }
      if (dto.payment_terms_days !== undefined) {
        patch.payment_terms_days = dto.payment_terms_days;
      }

      if (dto.tax_registration_no !== undefined) {
        const tax = dto.tax_registration_no.trim() || null;

        if (before.customer_type === 'company' && !tax) {
          throw unprocessable(
            'SAL_TAX_NUMBER_REQUIRED',
            'A company needs a tax registration number.',
            { field: 'tax_registration_no' },
          );
        }

        if (before.customer_type === 'company' && tax) {
          await this.assertTaxFree(trx, tax, id);
        }

        patch.tax_registration_no = tax;
      }

      if (
        dto.default_currency_code !== undefined &&
        dto.default_currency_code.toUpperCase() !== before.default_currency_code
      ) {
        const used = await trx('sal_invoices')
          .withSchema(APP)
          .where({ customer_id: id })
          .select<{ id: string }[]>('id')
          .first();

        if (used) {
          throw conflict(
            'SAL_CURRENCY_LOCKED',
            'The currency cannot change once the customer has invoices.',
          );
        }

        patch.default_currency_code = dto.default_currency_code.toUpperCase();
      }

      if (
        dto.sales_rep_user_id !== undefined ||
        dto.collector_user_id !== undefined
      ) {
        await this.assertUsers(trx, [
          dto.sales_rep_user_id,
          dto.collector_user_id,
        ]);

        if (dto.sales_rep_user_id !== undefined) {
          patch.sales_rep_user_id = dto.sales_rep_user_id;
        }
        if (dto.collector_user_id !== undefined) {
          patch.collector_user_id = dto.collector_user_id;
        }
      }

      if (dto.tax_exemption_id !== undefined) {
        await this.assertExemption(trx, dto.tax_exemption_id);
        patch.tax_exemption_id = dto.tax_exemption_id;
      }

      let linkAfter = before.linked_crm_customer_id;

      if (dto.linked_crm_customer_id !== undefined) {
        linkAfter = dto.linked_crm_customer_id;

        if (linkAfter !== before.linked_crm_customer_id) {
          if (linkAfter) await this.assertCrmLinkable(trx, linkAfter, id);

          if (before.linked_crm_customer_id) {
            await this.setCrmBackLink(trx, before.linked_crm_customer_id, null);
          }

          if (linkAfter) await this.setCrmBackLink(trx, linkAfter, id);

          patch.linked_crm_customer_id = linkAfter;
        }
      }

      const houseAfter =
        dto.house_account_enabled ?? before.house_account_enabled;

      if (houseAfter && !linkAfter) {
        throw unprocessable(
          'SAL_HOUSE_ACCOUNT_NEEDS_CRM_LINK',
          'A house account needs the customer to be linked to a CRM customer.',
        );
      }

      if (dto.house_account_enabled !== undefined || !linkAfter) {
        patch.house_account_enabled = linkAfter ? houseAfter : false;
      }

      let statusEvent: string | null = null;

      if (dto.status !== undefined && dto.status !== before.status) {
        await this.assertStatusChange(trx, before, dto);
        patch.status = dto.status;
        patch.blacklist_reason =
          dto.status === 'blacklisted' ? dto.blacklist_reason?.trim() : null;
        statusEvent = 'customer_status_changed';
      }

      if (Object.keys(patch).length === 0) return;

      const [after] = await trx('sal_customers')
        .withSchema(APP)
        .where({ id })
        .update({ ...patch, updated_at: trx.fn.now(), updated_by: userId })
        .returning<SalCustomerRow[]>('*');

      await this.audit.record(
        {
          customerId: id,
          entityType: 'sal_customer',
          entityId: id,
          eventType: statusEvent ?? 'customer_updated',
          before: { status: before.status, name: before.legal_name_ar },
          after: {
            status: after.status,
            name: after.legal_name_ar,
            changed: Object.keys(patch),
          },
          actorUserId: userId,
        },
        trx,
      );
    });

    return this.get(id);
  }

  private async assertStatusChange(
    trx: Knex.Transaction,
    customer: SalCustomerRow,
    dto: UpdateSalCustomerDto,
  ): Promise<void> {
    if (dto.status === 'blacklisted' && !dto.blacklist_reason?.trim()) {
      throw unprocessable(
        'SAL_BLACKLIST_REASON_REQUIRED',
        'A blacklisted customer needs a reason.',
        { field: 'blacklist_reason' },
      );
    }

    if (dto.status === 'inactive') {
      const position = await this.credit.position(trx, customer);
      const open = await trx('sal_invoices')
        .withSchema(APP)
        .where({ customer_id: customer.id, status: 'posted' })
        .whereRaw(
          'total_amount - paid_amount - credited_amount - written_off_amount > 0',
        )
        .select<{ id: string }[]>('id')
        .first();

      if (open || position.outstanding !== '0.0000') {
        throw conflict(
          'SAL_CUSTOMER_HAS_BALANCE',
          'A customer with an open balance cannot be made inactive; put it on hold instead.',
          { outstanding: position.outstanding },
        );
      }
    }
  }

  /* ----------------------------- contacts ------------------------- */

  async listContacts(customerId: string): Promise<ContactRow[]> {
    return this.db()('sal_customer_contacts')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .orderBy([
        { column: 'is_primary', order: 'desc' },
        { column: 'full_name', order: 'asc' },
      ])
      .select<ContactRow[]>('*');
  }

  async addContact(
    customerId: string,
    dto: ContactDto,
    user: AuthenticatedUserContext,
  ): Promise<ContactRow> {
    return this.db().transaction(async (trx) => {
      await this.credit.requireCustomer(trx, customerId, true);

      const row = await this.insertContact(trx, customerId, dto);

      await this.audit.record(
        {
          customerId,
          entityType: 'sal_customer_contact',
          entityId: row.id,
          eventType: 'contact_added',
          after: { name: row.full_name, role: row.role },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async updateContact(
    customerId: string,
    contactId: string,
    dto: UpdateContactDto,
    user: AuthenticatedUserContext,
  ): Promise<ContactRow> {
    return this.db().transaction(async (trx) => {
      await this.credit.requireCustomer(trx, customerId, true);

      const existing = await this.requireContact(trx, customerId, contactId);

      if (dto.is_primary) {
        await trx('sal_customer_contacts')
          .withSchema(APP)
          .where({ customer_id: customerId })
          .update({ is_primary: false });
      }

      const [row] = await trx('sal_customer_contacts')
        .withSchema(APP)
        .where({ id: contactId })
        .update({
          full_name: dto.full_name?.trim() ?? existing.full_name,
          role: dto.role ?? existing.role,
          phone: dto.phone ?? existing.phone,
          email: dto.email ?? existing.email,
          is_primary: dto.is_primary ?? existing.is_primary,
          updated_at: trx.fn.now(),
        })
        .returning<ContactRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'sal_customer_contact',
          entityId: contactId,
          eventType: 'contact_updated',
          before: { name: existing.full_name },
          after: { name: row.full_name },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async removeContact(
    customerId: string,
    contactId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      await this.credit.requireCustomer(trx, customerId, true);

      const existing = await this.requireContact(trx, customerId, contactId);
      const used = await trx('sal_statement_sends')
        .withSchema(APP)
        .where({ contact_id: contactId })
        .select<{ id: string }[]>('id')
        .first();

      if (used) {
        throw conflict(
          'SAL_CONTACT_IN_USE',
          'This contact received a statement and is kept for the record.',
        );
      }

      await trx('sal_customer_contacts')
        .withSchema(APP)
        .where({ id: contactId })
        .delete();
      await this.audit.record(
        {
          customerId,
          entityType: 'sal_customer_contact',
          entityId: contactId,
          eventType: 'contact_removed',
          before: { name: existing.full_name },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });
  }

  private async requireContact(
    trx: Knex.Transaction,
    customerId: string,
    contactId: string,
  ): Promise<ContactRow> {
    const row = await trx('sal_customer_contacts')
      .withSchema(APP)
      .where({ id: contactId, customer_id: customerId })
      .select<ContactRow[]>('*')
      .first();

    if (!row) throw notFound('SAL_CONTACT_NOT_FOUND', 'Contact was not found.');

    return row;
  }

  private async insertContact(
    trx: Knex.Transaction,
    customerId: string,
    dto: ContactDto,
  ): Promise<ContactRow> {
    if (dto.is_primary) {
      await trx('sal_customer_contacts')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .update({ is_primary: false });
    }

    const [row] = await trx('sal_customer_contacts')
      .withSchema(APP)
      .insert({
        customer_id: customerId,
        full_name: dto.full_name.trim(),
        role: dto.role ?? null,
        phone: dto.phone ?? null,
        email: dto.email ?? null,
        is_primary: dto.is_primary ?? false,
      })
      .returning<ContactRow[]>('*');

    return row;
  }

  /* ----------------------------- helpers -------------------------- */

  private async assertTaxFree(
    trx: Knex.Transaction,
    tax: string,
    exceptId: string | null,
  ): Promise<void> {
    const query = trx('sal_customers')
      .withSchema(APP)
      .where({ customer_type: 'company', tax_registration_no: tax });

    if (exceptId) query.whereNot({ id: exceptId });

    const found = await query.select<{ id: string }[]>('id').first();

    if (found) {
      throw conflict(
        'SAL_TAX_NUMBER_DUPLICATE',
        'The tax number is already used by another company.',
        { customer_id: found.id },
      );
    }
  }

  private async assertCrmLinkable(
    trx: Knex.Transaction,
    crmId: string,
    selfId: string | null,
  ): Promise<void> {
    const crm = await this.crmOf(trx, crmId);

    if (!crm) {
      throw notFound(
        'CRM_CUSTOMER_NOT_FOUND',
        'The CRM customer was not found.',
      );
    }

    if (crm.anonymized_at || crm.merged_into) {
      throw conflict(
        'CRM_CUSTOMER_INACTIVE',
        'That CRM customer file is anonymized or merged.',
      );
    }

    const query = trx('sal_customers')
      .withSchema(APP)
      .where({ linked_crm_customer_id: crmId });

    if (selfId) query.whereNot({ id: selfId });

    const taken = await query.select<{ id: string }[]>('id').first();

    if (taken) {
      throw conflict(
        'SAL_CRM_ALREADY_LINKED',
        'That CRM customer is already linked to another corporate customer.',
        { customer_id: taken.id },
      );
    }
  }

  /* keeps the CRM side (crm_customers.sal_customer_id) in step */
  private async setCrmBackLink(
    trx: Knex.Transaction,
    crmId: string,
    salId: string | null,
  ): Promise<void> {
    await trx('crm_customers')
      .withSchema(APP)
      .where({ id: crmId })
      .update({ sal_customer_id: salId });
  }

  private async assertUsers(
    trx: Knex.Transaction,
    ids: (string | undefined)[],
  ): Promise<void> {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];

    if (wanted.length === 0) return;

    const found = await trx('sec_users')
      .withSchema(APP)
      .whereIn('id', wanted)
      .select<{ id: string }[]>('id');

    if (found.length !== wanted.length) {
      throw unprocessable(
        'SAL_USER_NOT_FOUND',
        'A selected user was not found.',
      );
    }
  }

  private async assertExemption(
    trx: Knex.Transaction,
    id: string | null,
  ): Promise<void> {
    if (!id) return;

    const row = await trx('tax_invoice_exemptions')
      .withSchema(APP)
      .where({ id })
      .select<{ status: string }[]>('status')
      .first();

    if (!row) {
      throw unprocessable(
        'EXEMPTION_NOT_FOUND',
        'The tax exemption was not found.',
      );
    }

    if (row.status !== 'approved') {
      throw conflict(
        'EXEMPTION_NOT_APPROVED',
        'Only an approved, unused tax exemption can be attached.',
        { status: row.status },
      );
    }
  }

  private async baseCurrency(trx: Knex.Transaction): Promise<string> {
    const head = await trx('branches')
      .withSchema(APP)
      .where({ is_head_office: true })
      .select<{ currency_code: string }[]>('currency_code')
      .first();

    if (head) return head.currency_code;

    const any = await trx('branches')
      .withSchema(APP)
      .select<{ currency_code: string }[]>('currency_code')
      .first();

    if (!any) {
      throw unprocessable(
        'SAL_NO_BRANCH',
        'No branch exists to take the currency from.',
      );
    }

    return any.currency_code;
  }
}
