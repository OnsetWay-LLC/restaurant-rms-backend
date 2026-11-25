import { ForbiddenException } from '@nestjs/common';
import type { Knex } from 'knex';

/*
 * P3 / G1 — segregation of duties for the HR and attendance approvals:
 * the person who did the first approval stage cannot do the second one, and
 * the person who recorded a penalty cannot approve it. The single exception
 * is the same switch the accounting approvals use (acc_settings.
 * allow_self_approval, BR-ACC-09), for a small restaurant with one manager.
 */
export async function selfApprovalAllowed(
  db: Knex | Knex.Transaction,
): Promise<boolean> {
  const row = await db('acc_settings')
    .withSchema('app')
    .where({ id: 1 })
    .select<{ allow_self_approval: boolean }[]>('allow_self_approval')
    .first();

  return row?.allow_self_approval === true;
}

/* the actor of the second stage must not be the actor of the first one */
export async function assertDifferentApprover(
  db: Knex | Knex.Transaction,
  firstStageUserId: string | null,
  actorUserId: string,
): Promise<void> {
  if (firstStageUserId === null || firstStageUserId !== actorUserId) {
    return;
  }

  if (await selfApprovalAllowed(db)) {
    return;
  }

  throw new ForbiddenException({
    code: 'SAME_APPROVER_BOTH_STAGES',
    message:
      'The second approval must be done by a different user than the first one.',
  });
}

/* the creator of a record must not approve it */
export async function assertCreatorNotApprover(
  db: Knex | Knex.Transaction,
  creatorUserId: string | null,
  actorUserId: string,
): Promise<void> {
  if (creatorUserId === null || creatorUserId !== actorUserId) {
    return;
  }

  if (await selfApprovalAllowed(db)) {
    return;
  }

  throw new ForbiddenException({
    code: 'SELF_APPROVAL_NOT_ALLOWED',
    message: 'The person who recorded this cannot approve it.',
  });
}
