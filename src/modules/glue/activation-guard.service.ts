import { ForbiddenException, Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { restaurantToday } from '../organization/ext/common/org.util';

import { APP, isIsoDay } from './glue.constants';
import type { GlueModuleCode } from './glue.constants';

/*
 * Z1_GLUE: the module-activation check (FR-ORG-020, BR-ORG-15) for the
 * modules that create documents. Same rule as ActivationService.check: when
 * org_settings.enforce_activation is ON a branch may use a module only inside
 * a dated, active activation (403 MODULE_NOT_ACTIVE). With the switch OFF
 * (default) it does nothing. The closed-period half of ActivationService is
 * NOT repeated here: posting already refuses closed periods. This class only
 * needs the database, so any module can inject it (the module is global).
 */
@Injectable()
export class ActivationGuardService {
  constructor(private readonly databaseService: DatabaseService) {}

  async assert(
    branchId: string | null | undefined,
    moduleCode: GlueModuleCode,
    date?: string | null,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    if (!branchId) return;

    const connection = db ?? this.databaseService.getConnection();
    const org = await connection('org_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<{ enforce_activation: boolean }[]>('enforce_activation')
      .first();

    if (!org?.enforce_activation) return;

    const given = date?.slice(0, 10);
    const day = isIsoDay(given) ? given : await restaurantToday(connection);
    const active = await connection('org_module_activations')
      .withSchema(APP)
      .where({ branch_id: branchId, module_code: moduleCode, status: 'active' })
      .where('activated_from', '<=', day)
      .where((inner) => {
        void inner.whereNull('activated_to').orWhere('activated_to', '>=', day);
      })
      .select<{ id: string }[]>('id')
      .first();

    if (!active) {
      throw new ForbiddenException({
        code: 'MODULE_NOT_ACTIVE',
        message: `Module ${moduleCode} is not active for this branch on ${day}.`,
        branch_id: branchId,
        module_code: moduleCode,
      });
    }
  }
}
