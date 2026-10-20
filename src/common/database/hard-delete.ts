import type { Knex } from 'knex';

/*
 * Pending_Changes A2 — DELETE of a configuration record:
 * unused → deleted for good; has history → archived.
 *
 * tryHardDelete runs the DELETE inside a savepoint. When another table
 * still points at the row (foreign key violation, 23503 / 23001) the savepoint
 * is rolled back and false is returned so the caller archives instead.
 * Callers must check CASCADE references themselves before calling it.
 */
export type DeleteOutcome = { deleted: true } | { archived: true };

/*
 * 23503 = foreign_key_violation (NO ACTION references),
 * 23001 = restrict_violation (ON DELETE RESTRICT references).
 */
export function isForeignKeyViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const code = (error as { code?: unknown }).code;

  return code === '23503' || code === '23001';
}

export async function tryHardDelete(
  trx: Knex.Transaction,
  table: string,
  id: string,
): Promise<boolean> {
  try {
    await trx.transaction(async (savepoint) => {
      await savepoint(table).withSchema('app').where({ id }).del();
    });

    return true;
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      return false;
    }

    throw error;
  }
}
