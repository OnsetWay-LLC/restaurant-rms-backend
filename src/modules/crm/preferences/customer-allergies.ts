import type { Knex } from 'knex';

const APP = 'app';

/* what a cashier / the kitchen must see about a customer's allergies (FR-CRM-005) */
export interface CustomerAllergy {
  value: string;
  severity: string | null;
}

interface AllergyRow {
  customer_id: string;
  value: string;
  severity: string | null;
}

const SEVERITY_RANK: Record<string, number> = {
  anaphylactic: 0,
  severe: 1,
  moderate: 2,
  mild: 3,
};

/*
 * Allergies of several customers at once (customer id -> allergies, worst
 * severity first). An anonymised or merged customer has none. Read only: the
 * POS order view and the kitchen tickets use it so the warning follows the
 * customer attached to the order (Acceptance criteria 1 and 2 of FR-CRM-005).
 */
export async function allergiesOfCustomers(
  db: Knex | Knex.Transaction,
  customerIds: string[],
): Promise<Map<string, CustomerAllergy[]>> {
  const result = new Map<string, CustomerAllergy[]>();
  const ids = [...new Set(customerIds)];

  if (ids.length === 0) return result;

  const rows = await db('crm_customer_preferences as p')
    .withSchema(APP)
    .join('crm_customers as c', 'c.id', 'p.customer_id')
    .whereIn('p.customer_id', ids)
    .where('p.preference_type', 'allergy')
    .whereNull('c.anonymized_at')
    .select<AllergyRow[]>('p.customer_id', 'p.value', 'p.severity');

  for (const row of rows) {
    const list = result.get(row.customer_id) ?? [];

    list.push({ value: row.value, severity: row.severity });
    result.set(row.customer_id, list);
  }

  for (const list of result.values()) {
    list.sort(
      (a, b) =>
        (SEVERITY_RANK[a.severity ?? ''] ?? 9) -
        (SEVERITY_RANK[b.severity ?? ''] ?? 9),
    );
  }

  return result;
}
