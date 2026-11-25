import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { SetSesPolicyDto } from './dto/ses.dto';
import { audit, getPolicy } from './ses-common';

const APP = 'app';

/* Branch thresholds for variance, cash-out approval and large cash-in. */
@Injectable()
export class SesPolicyService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    return { branch_id: branchId, ...(await getPolicy(this.db(), branchId)) };
  }

  async set(dto: SetSesPolicyDto, user: AuthenticatedUserContext) {
    const branch = await this.db()('branches')
      .withSchema(APP)
      .where({ id: dto.branch_id })
      .select<{ id: string }[]>('id')
      .first();

    if (!branch) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    await this.db().transaction(async (trx) => {
      await trx('ses_variance_policies')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          threshold_amount: dto.threshold_amount,
          payout_approval_threshold: dto.payout_approval_threshold,
          large_cash_in_threshold: dto.large_cash_in_threshold,
          updated_by: user.claims.sub,
        })
        .onConflict('branch_id')
        .merge({
          threshold_amount: dto.threshold_amount,
          payout_approval_threshold: dto.payout_approval_threshold,
          large_cash_in_threshold: dto.large_cash_in_threshold,
          updated_by: user.claims.sub,
          updated_at: trx.fn.now(),
        });

      await audit(trx, {
        branchId: dto.branch_id,
        entityType: 'policy',
        entityId: null,
        eventType: 'ses.policy.updated',
        details: dto,
        actorUserId: user.claims.sub,
      });
    });

    return {
      branch_id: dto.branch_id,
      ...(await getPolicy(this.db(), dto.branch_id)),
    };
  }
}
