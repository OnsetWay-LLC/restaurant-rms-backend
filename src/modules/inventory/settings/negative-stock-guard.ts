import { ForbiddenException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

/*
 * C1 — allowing negative stock (the global setting and the item flag) is
 * an OWNER-only decision.
 */
export function assertOwnerForNegativeStock(
  user: AuthenticatedUserContext,
): void {
  const isOwner = user.authorization.assignments.some(
    (assignment) => assignment.role_code === 'OWNER',
  );

  if (!isOwner) {
    throw new ForbiddenException({
      code: 'NEGATIVE_STOCK_OWNER_ONLY',
      message: 'Only the OWNER can change the negative stock permission.',
    });
  }
}
