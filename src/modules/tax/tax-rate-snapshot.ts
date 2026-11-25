import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * Scan helper (2026-11-11): the rate that is in force today for a tax
 * group code. A scan answers the rate itself, not only the group code.
 * The country comes from the branch when one is known; otherwise the
 * newest head-office rate of any country is used.
 */
export interface TaxRateSnapshot {
  tax_group_code: string;
  tax_treatment: string | null;
  rate_percent: string | null;
  country_code: string | null;
  effective_from: string | null;
}

export async function loadTaxRateSnapshots(
  knex: Knex,
  codes: Array<string | null | undefined>,
  branchId?: string | null,
): Promise<Map<string, TaxRateSnapshot>> {
  const wanted = [
    ...new Set(codes.filter((c): c is string => Boolean(c)).map((c) => c)),
  ];
  const out = new Map<string, TaxRateSnapshot>();

  if (!wanted.length) return out;

  let country: string | null = null;

  if (branchId) {
    const branch = await knex
      .from(`${APP_SCHEMA}.branches`)
      .select('country_code')
      .where({ id: branchId })
      .first<{ country_code: string | null } | undefined>();

    country = branch?.country_code ?? null;
  }

  const groups = await knex
    .from(`${APP_SCHEMA}.tax_groups`)
    .select('id', 'code', 'tax_treatment')
    .whereIn('code', wanted)
    .then(
      (r) => r as Array<{ id: string; code: string; tax_treatment: string }>,
    );

  for (const group of groups) {
    const rates = await knex
      .from(`${APP_SCHEMA}.tax_rates`)
      .select('rate_value', 'country_code', 'effective_from')
      .where('tax_group_id', group.id)
      .whereNull('cancelled_at')
      .whereRaw('effective_from <= CURRENT_DATE')
      .whereRaw('(effective_to IS NULL OR effective_to >= CURRENT_DATE)')
      .modify((q) => {
        if (country) q.where('country_code', country);
      })
      .orderBy('effective_from', 'desc')
      .limit(1)
      .then(
        (r) =>
          r as Array<{
            rate_value: string;
            country_code: string;
            effective_from: string | Date;
          }>,
      );
    const rate = rates[0];

    out.set(group.code, {
      tax_group_code: group.code,
      tax_treatment: group.tax_treatment,
      rate_percent: rate
        ? group.tax_treatment === 'standard'
          ? Number(rate.rate_value).toFixed(4)
          : '0.0000'
        : null,
      country_code: rate?.country_code ?? null,
      effective_from: rate
        ? new Date(rate.effective_from).toISOString().slice(0, 10)
        : null,
    });
  }

  return out;
}
