import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type {
  CreatePreferenceDto,
  UpdatePreferenceDto,
} from '../dto/preference.dto';

const APP = 'app';

export interface PreferenceRow {
  id: string;
  customer_id: string;
  preference_type: string;
  value: string;
  severity: string | null;
  notes: string | null;
  created_at: Date;
  updated_at: Date | null;
  created_by: string | null;
}

/*
 * FR-CRM-005 — dietary preferences, allergies and favourite items.
 * An allergy always carries a severity (BR-CRM-06). Allergies are health
 * data: every add / delete is audited with the full value.
 */
@Injectable()
export class PreferencesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async assertCustomer(customerId: string): Promise<void> {
    const row = await this.db()<{ id: string; anonymized_at: Date | null }>(
      'crm_customers',
    )
      .withSchema(APP)
      .select('id', 'anonymized_at')
      .where({ id: customerId })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }
  }

  async list(customerId: string): Promise<PreferenceRow[]> {
    await this.assertCustomer(customerId);

    return this.db()<PreferenceRow>('crm_customer_preferences')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .orderBy([
        { column: 'preference_type', order: 'asc' },
        { column: 'created_at', order: 'asc' },
      ]);
  }

  async create(
    customerId: string,
    dto: CreatePreferenceDto,
    user: AuthenticatedUserContext,
  ): Promise<PreferenceRow> {
    await this.assertCustomer(customerId);

    if (dto.preference_type === 'allergy' && !dto.severity) {
      throw new UnprocessableEntityException({
        code: 'CRM_ALLERGY_SEVERITY_REQUIRED',
        message: 'An allergy needs a severity level.',
      });
    }

    const value = dto.value.trim();

    if (!value) {
      throw new UnprocessableEntityException({
        code: 'CRM_PREFERENCE_VALUE_REQUIRED',
        message: 'The preference value is empty.',
      });
    }

    const existing = await this.db()<{
      id: string;
      customer_id: string;
      preference_type: string;
    }>('crm_customer_preferences')
      .withSchema(APP)
      .where({ customer_id: customerId, preference_type: dto.preference_type })
      .whereRaw('lower(value) = ?', [value.toLowerCase()])
      .select('id')
      .first();

    if (existing) {
      throw new ConflictException({
        code: 'CRM_PREFERENCE_DUPLICATE',
        message: 'This preference already exists; edit the existing one.',
        existing_preference_id: existing.id,
      });
    }

    return this.db().transaction(async (trx) => {
      const [row] = await trx('crm_customer_preferences')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          preference_type: dto.preference_type,
          value,
          severity: dto.preference_type === 'allergy' ? dto.severity : null,
          notes: dto.notes ?? null,
          created_by: user.claims.sub,
        })
        .returning<PreferenceRow[]>('*');

      if (dto.preference_type === 'allergy') {
        await this.audit.record(
          {
            customerId,
            entityType: 'crm_customer_preference',
            entityId: row.id,
            eventType: 'allergy_added',
            after: { value, severity: dto.severity, notes: dto.notes ?? null },
            actorUserId: user.claims.sub,
          },
          trx,
        );
      }

      return row;
    });
  }

  /* X1_REMAINING: edit value / severity / notes of one preference (audited with before and after) */
  async update(
    customerId: string,
    preferenceId: string,
    dto: UpdatePreferenceDto,
    user: AuthenticatedUserContext,
  ): Promise<PreferenceRow> {
    await this.assertCustomer(customerId);

    return this.db().transaction(async (trx) => {
      const row = await trx<PreferenceRow>('crm_customer_preferences')
        .withSchema(APP)
        .where({ id: preferenceId, customer_id: customerId })
        .forUpdate()
        .first();

      if (!row) {
        throw new NotFoundException({
          code: 'CRM_PREFERENCE_NOT_FOUND',
          message: 'Preference was not found.',
        });
      }

      const patch: Record<string, unknown> = {};

      if (dto.value !== undefined) {
        const value = dto.value.trim();

        if (!value) {
          throw new UnprocessableEntityException({
            code: 'CRM_PREFERENCE_VALUE_REQUIRED',
            message: 'The preference value is empty.',
          });
        }

        if (value.toLowerCase() !== row.value.toLowerCase()) {
          const clash = await trx('crm_customer_preferences')
            .withSchema(APP)
            .where({
              customer_id: customerId,
              preference_type: row.preference_type,
            })
            .whereNot({ id: preferenceId })
            .whereRaw('lower(value) = ?', [value.toLowerCase()])
            .select<{ id: string }[]>('id')
            .first();

          if (clash) {
            throw new ConflictException({
              code: 'CRM_PREFERENCE_DUPLICATE',
              message: 'This preference already exists; edit the existing one.',
              existing_preference_id: clash.id,
            });
          }
        }

        patch.value = value;
      }

      if (dto.severity !== undefined) {
        if (row.preference_type !== 'allergy') {
          throw new UnprocessableEntityException({
            code: 'CRM_SEVERITY_ONLY_ALLERGY',
            message: 'Only an allergy has a severity level.',
          });
        }

        patch.severity = dto.severity;
      }

      if (dto.notes !== undefined) patch.notes = dto.notes.trim() || null;

      if (Object.keys(patch).length === 0) return row;

      const [updated] = await trx('crm_customer_preferences')
        .withSchema(APP)
        .where({ id: preferenceId })
        .update({ ...patch, updated_at: trx.fn.now() })
        .returning<PreferenceRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_customer_preference',
          entityId: preferenceId,
          eventType:
            row.preference_type === 'allergy'
              ? 'allergy_updated'
              : 'preference_updated',
          before: {
            value: row.value,
            severity: row.severity,
            notes: row.notes,
          },
          after: {
            value: updated.value,
            severity: updated.severity,
            notes: updated.notes,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return updated;
    });
  }

  async remove(
    customerId: string,
    preferenceId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      const row = await trx<PreferenceRow>('crm_customer_preferences')
        .withSchema(APP)
        .where({ id: preferenceId, customer_id: customerId })
        .forUpdate()
        .first();

      if (!row) {
        throw new NotFoundException({
          code: 'CRM_PREFERENCE_NOT_FOUND',
          message: 'Preference was not found.',
        });
      }

      await trx('crm_customer_preferences')
        .withSchema(APP)
        .where({ id: preferenceId })
        .delete();

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_customer_preference',
          entityId: preferenceId,
          eventType:
            row.preference_type === 'allergy'
              ? 'allergy_removed'
              : 'preference_removed',
          before: {
            preference_type: row.preference_type,
            value: row.value,
            severity: row.severity,
            notes: row.notes,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });
  }
}
