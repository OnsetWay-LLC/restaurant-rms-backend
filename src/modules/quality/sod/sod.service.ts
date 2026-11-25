import { ForbiddenException, Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { QualityAuditService } from '../common/quality-audit.service';
import { APP, notFound, validationError } from '../common/quality.util';
import type { Db } from '../common/quality.util';
import {
  BulkSegregationDto,
  UpdateSegregationRuleDto,
} from '../dto/quality.dto';

export interface SegregationRule {
  id: string;
  code: string;
  name_ar: string;
  name_en: string;
  create_permission: string;
  approve_permission: string;
  is_enabled: boolean;
  exempt_branch_ids: string[];
  exemption_reason: string | null;
  updated_at: Date;
}

const COLUMNS = [
  'id',
  'code',
  'name_ar',
  'name_en',
  'create_permission',
  'approve_permission',
  'is_enabled',
  'exempt_branch_ids',
  'exemption_reason',
  'updated_at',
];

/*
 * FR-QLT-012 / BR-QLT-14 / BR-QLT-17 - the creator of a sensitive record
 * cannot be its approver while the rule is on. A branch exception (or a
 * disabled rule) lets him through, but the record is flagged
 * self_approved so every report shows it.
 */
@Injectable()
export class SodService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: QualityAuditService,
  ) {}

  async list(): Promise<SegregationRule[]> {
    return this.database
      .getConnection()('qlt_segregation_rules')
      .withSchema(APP)
      .select<SegregationRule[]>(COLUMNS)
      .orderBy('code');
  }

  /*
   * Returns true when the actor is also the creator and was allowed
   * through (record gets self_approved = true).
   */
  async check(
    db: Db,
    ruleCode: string,
    creatorUserId: string | null,
    actorUserId: string,
    branchId: string | null,
  ): Promise<boolean> {
    if (creatorUserId === null || creatorUserId !== actorUserId) {
      return false;
    }

    const rule = await db('qlt_segregation_rules')
      .withSchema(APP)
      .where({ code: ruleCode })
      .select<SegregationRule[]>(COLUMNS)
      .first();

    const exempt =
      rule !== undefined &&
      branchId !== null &&
      rule.exempt_branch_ids.includes(branchId);

    if (rule && rule.is_enabled && !exempt) {
      throw new ForbiddenException({
        code: 'SEGREGATION_OF_DUTIES_VIOLATION',
        message:
          'The user who created this record cannot approve it (segregation of duties).',
      });
    }

    return true;
  }

  async update(
    id: string,
    dto: UpdateSegregationRuleDto,
    actorUserId: string,
  ): Promise<SegregationRule> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const rule = await trx('qlt_segregation_rules')
        .withSchema(APP)
        .where({ id })
        .select<SegregationRule[]>(COLUMNS)
        .forUpdate()
        .first();

      if (!rule) {
        throw notFound('RULE_NOT_FOUND', 'Segregation rule was not found.');
      }

      if (dto.is_enabled === false && !dto.reason) {
        throw validationError('A reason is required to disable a rule.');
      }

      if (dto.exempt_branch_ids && dto.exempt_branch_ids.length > 0) {
        if (!dto.reason) {
          throw validationError('A reason is required for a branch exception.');
        }

        const found = await trx('branches')
          .withSchema(APP)
          .whereIn('id', dto.exempt_branch_ids)
          .count<{ count: string }[]>('id as count')
          .first();

        if (Number(found?.count ?? 0) !== new Set(dto.exempt_branch_ids).size) {
          throw validationError('Unknown branch in exempt_branch_ids.');
        }
      }

      const patch: Record<string, unknown> = {
        updated_by: actorUserId,
        updated_at: trx.fn.now(),
      };

      if (dto.is_enabled !== undefined) patch.is_enabled = dto.is_enabled;
      if (dto.exempt_branch_ids !== undefined) {
        patch.exempt_branch_ids = [...new Set(dto.exempt_branch_ids)];
      }
      if (dto.reason !== undefined) patch.exemption_reason = dto.reason;

      await trx('qlt_segregation_rules')
        .withSchema(APP)
        .where({ id })
        .update(patch);

      await this.audit.record(trx, {
        entity: 'qlt_segregation_rule',
        entityId: id,
        action: 'update',
        before: rule,
        after: dto,
        reason: dto.reason ?? null,
        actorUserId,
      });
    });

    const rows = await this.list();

    return rows.find((r) => r.id === id) as SegregationRule;
  }

  /* BR-QLT-17 - switching everything off needs an explicit confirmation */
  async bulk(
    dto: BulkSegregationDto,
    actorUserId: string,
  ): Promise<SegregationRule[]> {
    if (!dto.is_enabled && dto.confirm !== true) {
      throw validationError(
        'Disabling all rules needs confirm = true and a reason.',
      );
    }

    if (!dto.is_enabled && dto.reason.trim().length < 5) {
      throw validationError('A written reason (5+ characters) is required.');
    }

    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      await trx('qlt_segregation_rules').withSchema(APP).update({
        is_enabled: dto.is_enabled,
        updated_by: actorUserId,
        updated_at: trx.fn.now(),
      });

      await this.audit.record(trx, {
        entity: 'qlt_segregation_rule',
        action: dto.is_enabled ? 'enable_all' : 'disable_all',
        reason: dto.reason,
        actorUserId,
      });
    });

    return this.list();
  }
}
