import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import { CrmAuditService } from '../common/crm-audit.service';
import { hasCrmPermission } from '../common/crm-perms';
import { callingCodeOf, normalizePhone } from '../common/phone.util';
import type {
  CreateCustomerDto,
  ListCustomersQueryDto,
  UpdateCustomerDto,
} from '../dto/customer.dto';

const APP = 'app';

/* allergy severities that raise the red alert in the POS and on the KDS */
const ALERT_SEVERITIES = ['severe', 'life_threatening'];

export interface CustomerRow {
  id: string;
  phone: string;
  name: string;
  email: string | null;
  dob: string | null;
  gender: string | null;
  acquisition_source: string | null;
  lifetime_orders: number;
  lifetime_spend: string;
  first_order_at: Date | null;
  last_order_at: Date | null;
  segment_code: string;
  churn_risk_score: number | null;
  health_orders_90d: number;
  health_spend_90d: string;
  merged_into: string | null;
  is_blacklisted: boolean;
  blacklist_reason: string | null;
  consent_recorded_at: Date | null;
  consent_source: string | null;
  consent_version: string | null;
  anonymized_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface AllergyRow {
  id: string;
  value: string;
  severity: string;
}

export interface VipRow {
  tier_id: string;
  tier_code: string;
  tier_name: string;
  priority: number;
  effective_from: Date;
  at_risk_since: Date | null;
}

const CUSTOMER_COLUMNS = [
  'id',
  'phone',
  'name',
  'email',
  'dob::text as dob',
  'gender',
  'acquisition_source',
  'lifetime_orders',
  'lifetime_spend',
  'first_order_at',
  'last_order_at',
  'segment_code',
  'churn_risk_score',
  'health_orders_90d',
  'health_spend_90d',
  'merged_into',
  'is_blacklisted',
  'blacklist_reason',
  'consent_recorded_at',
  'consent_source',
  'consent_version',
  'anonymized_at',
  'created_at',
  'updated_at',
];

function isUniquePhoneViolation(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === 'ux_crm_customers_phone';
}

/*
 * FR-CRM-001 / FR-CRM-010 — the customer file. One file for the whole
 * restaurant; the phone (E.164) is the lookup key.
 */
@Injectable()
export class CustomersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async defaultCallingCode(): Promise<string> {
    const profile = await this.restaurant.getProfile();
    return callingCodeOf(profile.country_code);
  }

  private async currentConsentVersion(
    db: Knex | Knex.Transaction,
  ): Promise<string | null> {
    const row = await db('crm_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<{ consent_version: string }[]>('consent_version')
      .first();

    return row?.consent_version ?? null;
  }

  async parsePhone(raw: string): Promise<string> {
    const phone = normalizePhone(raw, await this.defaultCallingCode());

    if (!phone) {
      throw new UnprocessableEntityException({
        code: 'CRM_INVALID_PHONE',
        message: 'The phone number is not valid.',
      });
    }

    return phone;
  }

  /* ------------------------------ reads --------------------------- */

  async list(query: ListCustomersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const term = query.q?.trim();

    const build = () => {
      const q = this.db()('crm_customers')
        .withSchema(APP)
        .whereNull('merged_into');

      if (query.segment) q.where('segment_code', query.segment);
      if (query.vip_tier_id) {
        q.whereIn(
          'id',
          this.db()('crm_customer_vip_status')
            .withSchema(APP)
            .select('customer_id')
            .where({ tier_id: query.vip_tier_id }),
        );
      }
      if (query.blacklisted !== undefined) {
        q.where('is_blacklisted', query.blacklisted);
      }

      if (term) {
        const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`).toLowerCase()}%`;
        const digits = term.replace(/\D/g, '').replace(/^0+/, '');

        q.where((w) => {
          w.whereRaw('lower(name) like ?', [like]);
          if (digits.length >= 3) {
            w.orWhere('phone', 'like', `%${digits}%`);
          }
        });
      }

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select(
          'id',
          'phone',
          'name',
          'segment_code',
          'lifetime_orders',
          'lifetime_spend',
          'last_order_at',
          'is_blacklisted',
          'anonymized_at',
        )
        .orderBy('name', 'asc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }

  async lookupByPhone(rawPhone: string) {
    const phone = await this.parsePhone(rawPhone);
    const row = await this.db()('crm_customers')
      .withSchema(APP)
      .select<CustomerRow[]>(this.db().raw(CUSTOMER_COLUMNS.join(', ')))
      .where({ phone })
      .whereNull('anonymized_at')
      .whereNull('merged_into')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'No customer has this phone number.',
      });
    }

    return this.compose(row);
  }

  async get(id: string) {
    return this.compose(await this.requireCustomer(id));
  }

  async requireCustomer(
    id: string,
    db: Knex | Knex.Transaction = this.db(),
  ): Promise<CustomerRow> {
    const row = await db('crm_customers')
      .withSchema(APP)
      .select<CustomerRow[]>(db.raw(CUSTOMER_COLUMNS.join(', ')))
      .where({ id })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    return row;
  }

  /* the file with its VIP tier and the allergy alert (POS banner) */
  private async compose(row: CustomerRow) {
    const [vip, allergies] = await Promise.all([
      this.db()('crm_customer_vip_status as vs')
        .withSchema(APP)
        .join('crm_vip_tiers as t', 't.id', 'vs.tier_id')
        .where('vs.customer_id', row.id)
        .select<VipRow[]>(
          'vs.tier_id',
          't.tier_code',
          't.name as tier_name',
          't.priority',
          'vs.effective_from',
          'vs.at_risk_since',
        )
        .first(),
      this.db()('crm_customer_preferences')
        .withSchema(APP)
        .where({ customer_id: row.id, preference_type: 'allergy' })
        .select<AllergyRow[]>('id', 'value', 'severity')
        .orderBy('created_at', 'asc'),
    ]);

    return {
      ...row,
      vip: vip ?? null,
      allergies,
      allergy_alert: allergies.some((a) =>
        ALERT_SEVERITIES.includes(a.severity),
      ),
    };
  }

  /* ----------------------------- writes --------------------------- */

  async create(dto: CreateCustomerDto, user: AuthenticatedUserContext) {
    if (dto.consent_given !== true) {
      throw new UnprocessableEntityException({
        code: 'CRM_CONSENT_REQUIRED',
        message: 'The customer consent to data processing is required.',
      });
    }

    const phone = await this.parsePhone(dto.phone);
    await this.assertPhoneFree(phone);

    let id: string;

    try {
      id = await this.db().transaction(async (trx) => {
        const [row] = await trx('crm_customers')
          .withSchema(APP)
          .insert({
            phone,
            name: dto.name.trim(),
            email: dto.email ?? null,
            dob: dto.dob ?? null,
            gender: dto.gender ?? null,
            acquisition_source: dto.acquisition_source ?? null,
            consent_recorded_at: trx.fn.now(),
            consent_source: dto.consent_source ?? 'staff',
            consent_version:
              dto.consent_version ?? (await this.currentConsentVersion(trx)),
            created_by: user.claims.sub,
          })
          .returning<{ id: string }[]>('id');

        await this.audit.record(
          {
            customerId: row.id,
            entityType: 'crm_customer',
            entityId: row.id,
            eventType: 'customer_created',
            after: {
              phone,
              name: dto.name.trim(),
              consent_source: dto.consent_source ?? 'staff',
              consent_version: dto.consent_version ?? null,
            },
            actorUserId: user.claims.sub,
          },
          trx,
        );

        return row.id;
      });
    } catch (error) {
      if (isUniquePhoneViolation(error)) {
        await this.assertPhoneFree(phone);
      }
      throw error;
    }

    return this.get(id);
  }

  async update(
    id: string,
    dto: UpdateCustomerDto,
    user: AuthenticatedUserContext,
  ) {
    const before = await this.requireCustomer(id);

    if (before.anonymized_at) {
      throw new ConflictException({
        code: 'CRM_CUSTOMER_ANONYMIZED',
        message: 'An anonymized customer file cannot be changed.',
      });
    }

    const patch: Record<string, unknown> = {};

    if (dto.phone !== undefined) {
      const phone = await this.parsePhone(dto.phone);
      if (phone !== before.phone) {
        /* A1: the phone is the shared key, so only a manager changes it */
        if (!hasCrmPermission(user, 'crm.customer.change-phone')) {
          throw new ForbiddenException({
            code: 'CRM_PHONE_CHANGE_FORBIDDEN',
            message:
              'Only a branch manager or above can change a customer phone number.',
          });
        }
        await this.assertPhoneFree(phone, id);
        patch.phone = phone;
      }
    }

    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.email !== undefined) patch.email = dto.email;
    if (dto.dob !== undefined) patch.dob = dto.dob;
    if (dto.gender !== undefined) patch.gender = dto.gender;
    if (dto.acquisition_source !== undefined) {
      patch.acquisition_source = dto.acquisition_source;
    }

    if (dto.is_blacklisted !== undefined) {
      patch.is_blacklisted = dto.is_blacklisted;

      if (dto.is_blacklisted) {
        const reason = (
          dto.blacklist_reason ??
          before.blacklist_reason ??
          ''
        ).trim();
        if (!reason) {
          throw new UnprocessableEntityException({
            code: 'CRM_BLACKLIST_REASON_REQUIRED',
            message: 'A reason is required to blacklist a customer.',
          });
        }
        patch.blacklist_reason = reason;
      } else {
        patch.blacklist_reason = null;
      }
    } else if (dto.blacklist_reason !== undefined && before.is_blacklisted) {
      patch.blacklist_reason = dto.blacklist_reason;
    }

    if (Object.keys(patch).length === 0) {
      return this.get(id);
    }

    try {
      await this.db().transaction(async (trx) => {
        await trx('crm_customers')
          .withSchema(APP)
          .where({ id })
          .update({
            ...patch,
            updated_at: trx.fn.now(),
            updated_by: user.claims.sub,
          });

        const changedBefore: Record<string, unknown> = {};
        for (const key of Object.keys(patch)) {
          changedBefore[key] = (before as unknown as Record<string, unknown>)[
            key
          ];
        }

        await this.audit.record(
          {
            customerId: id,
            entityType: 'crm_customer',
            entityId: id,
            eventType: 'customer_updated',
            before: changedBefore,
            after: patch,
            actorUserId: user.claims.sub,
          },
          trx,
        );
      });
    } catch (error) {
      if (isUniquePhoneViolation(error) && typeof patch.phone === 'string') {
        await this.assertPhoneFree(patch.phone, id);
      }
      throw error;
    }

    return this.get(id);
  }

  private async assertPhoneFree(
    phone: string,
    exceptId?: string,
  ): Promise<void> {
    const q = this.db()<{
      id: string;
      phone: string;
      anonymized_at: Date | null;
    }>('crm_customers')
      .withSchema(APP)
      .where({ phone })
      .whereNull('anonymized_at')
      .whereNull('merged_into');

    if (exceptId) q.whereNot('id', exceptId);

    const existing = await q.select('id').first();

    if (existing) {
      throw new ConflictException({
        code: 'CRM_PHONE_DUPLICATE',
        message: 'A customer with this phone number already exists.',
        existing_customer_id: existing.id,
      });
    }
  }
}
