import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { assertBranchInScope } from '../../../../auth/authorization/data-scope';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../../database/database.service';
import { OrgAuditService } from '../common/org-audit.service';
import { OrgNotifyService } from '../common/org-notify.service';
import {
  APP,
  addDays,
  assertIsoDay,
  requireBranch,
  restaurantToday,
} from '../common/org.util';
import type { Db } from '../common/org.util';
import type {
  CreateTaxIdentityDto,
  UpdateTaxIdentityDto,
} from '../dto/org-ext.dto';
import { OrgSettingsService } from '../settings/org-settings.service';

export interface TaxIdentity {
  id: string;
  branch_id: string;
  legal_name: string;
  tax_registration_no: string;
  commercial_registration_no: string | null;
  country_code: string;
  valid_from: string;
  valid_to: string | null;
  created_at: Date;
  updated_at: Date | null;
}

const COLUMNS = [
  'id',
  'branch_id',
  'legal_name',
  'tax_registration_no',
  'commercial_registration_no',
  'country_code',
  'valid_from',
  'valid_to',
  'created_at',
  'updated_at',
];

const FAR = '9999-12-31';

/* the tax number format of each country (checked locally, no network) */
const FORMATS: Record<string, { pattern: RegExp; expected: string }> = {
  SA: {
    pattern: /^3\d{13}3$/,
    expected: '15 digits starting and ending with 3 (ZATCA VAT number)',
  },
  JO: { pattern: /^\d{6,10}$/, expected: '6 to 10 digits (JO tax number)' },
  EG: { pattern: /^\d{9}$/, expected: '9 digits (EG tax registration number)' },
  AE: { pattern: /^\d{15}$/, expected: '15 digits (AE TRN)' },
};

const GENERIC = {
  pattern: /^[A-Za-z0-9-]{5,20}$/,
  expected: '5 to 20 letters, digits or dashes',
};

/*
 * FR-ORG-022 / BR-ORG-20 - the legal and tax identity of a branch, with
 * validity periods that never overlap. EIV reads getActive() and nothing
 * else when it builds the invoice header; a branch without an active
 * identity on the invoice date is refused with 422 NO_ACTIVE_TAX_IDENTITY.
 */
@Injectable()
export class TaxIdentitiesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly notify: OrgNotifyService,
    private readonly settings: OrgSettingsService,
  ) {}

  async create(
    branchId: string,
    dto: CreateTaxIdentityDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TaxIdentity> {
    assertBranchInScope(scope, branchId);
    assertIsoDay(dto.valid_from, 'valid_from');

    if (dto.valid_to) {
      assertIsoDay(dto.valid_to, 'valid_to');

      if (dto.valid_to < dto.valid_from) {
        throw new UnprocessableEntityException({
          code: 'TAX_IDENTITY_DATES_INVALID',
          message: 'valid_to cannot be before valid_from.',
        });
      }
    }

    const country = dto.country_code.trim().toUpperCase();
    const number = dto.tax_registration_no.trim();
    const format = FORMATS[country] ?? GENERIC;

    if (!format.pattern.test(number)) {
      throw new UnprocessableEntityException({
        code: 'TAX_NUMBER_FORMAT_INVALID',
        message: `The tax number does not match the ${country} format: ${format.expected}.`,
        country_code: country,
        expected_format: format.expected,
      });
    }

    const knex = this.databaseService.getConnection();

    await requireBranch(knex, branchId);

    return knex.transaction(async (trx) => {
      await this.assertNoOverlap(
        trx,
        branchId,
        dto.valid_from,
        dto.valid_to ?? null,
        null,
      );

      const [row] = await trx('org_branch_tax_identities')
        .withSchema(APP)
        .insert({
          branch_id: branchId,
          legal_name: dto.legal_name.trim(),
          tax_registration_no: number,
          commercial_registration_no:
            dto.commercial_registration_no?.trim() || null,
          country_code: country,
          valid_from: dto.valid_from,
          valid_to: dto.valid_to ?? null,
          created_by: actorUserId,
        })
        .returning<TaxIdentity[]>(COLUMNS);

      await this.audit.record(trx, {
        entity: 'tax_identity',
        entityId: row.id,
        eventType: 'tax_identity_changed',
        branchId,
        after: row,
        actorUserId,
      });

      return row;
    });
  }

  async update(
    branchId: string,
    id: string,
    dto: UpdateTaxIdentityDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TaxIdentity> {
    assertBranchInScope(scope, branchId);

    const knex = this.databaseService.getConnection();
    const before = await this.require(knex, id);

    if (before.branch_id !== branchId) throw this.notFound();

    const patch: Record<string, unknown> = {};

    if (dto.legal_name !== undefined) patch.legal_name = dto.legal_name.trim();

    if (dto.valid_to !== undefined) {
      if (dto.valid_to === '') {
        patch.valid_to = null;
      } else {
        assertIsoDay(dto.valid_to, 'valid_to');

        if (dto.valid_to < before.valid_from) {
          throw new UnprocessableEntityException({
            code: 'TAX_IDENTITY_DATES_INVALID',
            message: 'valid_to cannot be before valid_from.',
          });
        }

        patch.valid_to = dto.valid_to;
      }

      patch.expiry_notified_at = null;
    }

    if (Object.keys(patch).length === 0) {
      throw new UnprocessableEntityException({
        code: 'TAX_IDENTITY_UPDATE_EMPTY',
        message: 'Send at least one field to change.',
      });
    }

    return knex.transaction(async (trx) => {
      if (dto.valid_to !== undefined) {
        await this.assertNoOverlap(
          trx,
          branchId,
          before.valid_from,
          (patch.valid_to as string | null) ?? null,
          id,
        );
      }

      const [after] = await trx('org_branch_tax_identities')
        .withSchema(APP)
        .where({ id })
        .update({ ...patch, updated_at: trx.fn.now() })
        .returning<TaxIdentity[]>(COLUMNS);

      await this.audit.record(trx, {
        entity: 'tax_identity',
        entityId: id,
        eventType: 'tax_identity_changed',
        branchId,
        before,
        after,
        actorUserId,
      });

      return after;
    });
  }

  async list(branchId: string, scope: DataScope): Promise<TaxIdentity[]> {
    assertBranchInScope(scope, branchId);

    const rows = await this.databaseService
      .getConnection()('org_branch_tax_identities')
      .withSchema(APP)
      .select<TaxIdentity[]>(COLUMNS)
      .where({ branch_id: branchId })
      .orderBy('valid_from', 'desc');

    return rows;
  }

  /*
   * The identity in force on `date` (today by default). Exported for EIV:
   * 422 NO_ACTIVE_TAX_IDENTITY when there is none.
   */
  async getActive(
    branchId: string,
    date?: string,
    db?: Db,
  ): Promise<TaxIdentity> {
    const connection = db ?? this.databaseService.getConnection();
    const day = date ?? (await restaurantToday(connection));

    assertIsoDay(day, 'date');

    const row = await connection('org_branch_tax_identities')
      .withSchema(APP)
      .select<TaxIdentity[]>(COLUMNS)
      .where({ branch_id: branchId })
      .where('valid_from', '<=', day)
      .where((inner) => {
        void inner.whereNull('valid_to').orWhere('valid_to', '>=', day);
      })
      .first();

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'NO_ACTIVE_TAX_IDENTITY',
        message: 'There is no active tax identity for this branch.',
        branch_id: branchId,
        date: day,
      });
    }

    return row;
  }

  getActiveScoped(
    branchId: string,
    date: string | undefined,
    scope: DataScope,
  ): Promise<TaxIdentity> {
    assertBranchInScope(scope, branchId);

    return this.getActive(branchId, date);
  }

  /* identities ending within `days` with no successor starting after them */
  async expiring(days: number | undefined): Promise<TaxIdentity[]> {
    const knex = this.databaseService.getConnection();
    const settings = await this.settings.get();
    const horizon = days ?? settings.tax_identity_notice_days;
    const today = await restaurantToday(knex);

    return knex('org_branch_tax_identities as t')
      .withSchema(APP)
      .select<TaxIdentity[]>(COLUMNS.map((column) => `t.${column}`))
      .whereNotNull('t.valid_to')
      .where('t.valid_to', '>=', today)
      .where('t.valid_to', '<=', addDays(today, horizon))
      .whereNotExists(
        knex('org_branch_tax_identities as n')
          .withSchema(APP)
          .select(knex.raw('1'))
          .whereRaw('n.branch_id = t.branch_id')
          .whereRaw('n.id <> t.id')
          .whereRaw('(n.valid_to IS NULL OR n.valid_to > t.valid_to)'),
      )
      .orderBy('t.valid_to', 'asc');
  }

  /* daily job: one warning per identity and end date */
  async notifyExpiring(): Promise<number> {
    const knex = this.databaseService.getConnection();
    const rows = await this.expiring(undefined);
    let sent = 0;

    for (const row of rows) {
      const flagged = await knex('org_branch_tax_identities')
        .withSchema(APP)
        .where({ id: row.id })
        .whereNull('expiry_notified_at')
        .update({ expiry_notified_at: knex.fn.now() });

      if (flagged === 0) continue;

      sent += 1;

      await this.notify.send({
        type: 'org.tax_identity.expiring',
        params: { legal_name: row.legal_name, valid_to: row.valid_to },
        entity: {
          kind: 'org_branch_tax_identity',
          id: row.id,
          label: row.legal_name,
        },
        branchId: row.branch_id,
        permissionCodes: ['org.tax_identity.manage'],
        dedupeKey: `org-tax-expiring-${row.id}-${row.valid_to ?? ''}`,
      });
    }

    return sent;
  }

  private async assertNoOverlap(
    db: Db,
    branchId: string,
    from: string,
    to: string | null,
    ignoreId: string | null,
  ): Promise<void> {
    const builder = db('org_branch_tax_identities')
      .withSchema(APP)
      .select('id')
      .where({ branch_id: branchId })
      .where('valid_from', '<=', to ?? FAR)
      .where((inner) => {
        void inner.whereNull('valid_to').orWhere('valid_to', '>=', from);
      });

    if (ignoreId) builder.whereNot({ id: ignoreId });

    if (await builder.first()) {
      throw new ConflictException({
        code: 'TAX_IDENTITY_OVERLAP',
        message:
          'The validity period overlaps another tax identity of the branch.',
        branch_id: branchId,
      });
    }
  }

  private async require(db: Db, id: string): Promise<TaxIdentity> {
    const row = await db('org_branch_tax_identities')
      .withSchema(APP)
      .select<TaxIdentity[]>(COLUMNS)
      .where({ id })
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'TAX_IDENTITY_NOT_FOUND',
      message: 'Tax identity was not found.',
    });
  }
}
