import { ConflictException, Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { TaxEngineRepository } from './tax-engine.repository';
import type { LockRow } from './tax-engine.repository';

/*
 * T2_TAX_RETURN: once a return is approved its period is locked for the
 * tax registers (customs declarations, adjustments, input-tax reviews)
 * and for a second return over the same days. Other modules (posting)
 * can call assertDateOpen; it is NOT wired into journal posting in this
 * wave (see NOTES.md).
 */
@Injectable()
export class TaxPeriodLockService {
  constructor(private readonly repository: TaxEngineRepository) {}

  async locksCovering(
    bookId: string,
    date: string,
    db?: Knex | Knex.Transaction,
  ): Promise<LockRow[]> {
    if (!(await this.repository.enforceLocks(db))) return [];

    return this.repository.locksCovering(bookId, date, db);
  }

  async assertDateOpen(
    bookId: string,
    date: string,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    const locks = await this.locksCovering(bookId, date.slice(0, 10), db);

    if (locks.length > 0) throw this.locked(locks);
  }

  /* a range that no active lock touches, ignoring the locks of `exceptReturnId` */
  async assertRangeOpen(
    bookId: string,
    from: string,
    to: string,
    exceptReturnId?: string,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    if (!(await this.repository.enforceLocks(db))) return;

    const locks = (
      await this.repository.locksOverlapping(bookId, from, to, db)
    ).filter((l) => l.return_id !== exceptReturnId);

    if (locks.length > 0) throw this.locked(locks);
  }

  private locked(locks: LockRow[]): ConflictException {
    return new ConflictException({
      code: 'TAX_PERIOD_LOCKED',
      message:
        'The tax period is locked because its return was approved. Amend the return, or release the lock with a reason.',
      locks: locks.map((l) => ({
        id: l.id,
        template_code: l.template_code,
        period_from: l.period_from,
        period_to: l.period_to,
        return_id: l.return_id,
      })),
    });
  }
}
