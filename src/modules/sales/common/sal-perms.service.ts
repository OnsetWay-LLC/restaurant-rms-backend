import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { NotificationsRepository } from '../../notifications/notifications.repository';

/*
 * Second-permission checks inside services (after the route guard passed),
 * and "does this other user hold permission X" for mandatory approvals.
 */
@Injectable()
export class SalPermsService {
  constructor(private readonly notifications: NotificationsRepository) {}

  can(
    user: AuthenticatedUserContext,
    code: string,
    branchId: string | null,
  ): boolean {
    return hasPermissionForBranch(
      user.authorization.assignments,
      code,
      branchId,
    );
  }

  async userHas(
    db: Knex | Knex.Transaction,
    userId: string,
    code: string,
    branchId: string | null,
  ): Promise<boolean> {
    const users = await this.notifications.usersWithPermission(
      db,
      code,
      branchId,
    );

    return users.includes(userId);
  }
}
