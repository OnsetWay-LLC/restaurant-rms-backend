import type { Knex } from 'knex';

import { SYSTEM_REGIMES, SYSTEM_TEMPLATES } from './tax-template.defaults';
import type { TemplateDef } from './tax-engine.types';

const S = 'app';

/* the columns of tax_return_template_boxes for one box of a definition */
export function boxRows(
  templateId: string,
  def: TemplateDef,
): Record<string, unknown>[] {
  return def.boxes.map((box) => ({
    template_id: templateId,
    key: box.key,
    section: box.section,
    sort_order: box.sort_order,
    label_ar: box.label_ar,
    label_en: box.label_en,
    memo: box.memo,
    official_no: box.official_no,
    official_ref: box.official_ref,
    verification: box.verification,
    value_spec: box.value === null ? null : JSON.stringify(box.value),
    tax_spec: box.tax === null ? null : JSON.stringify(box.tax),
    manual_group: box.manual_group,
    help_ar: box.help_ar,
    help_en: box.help_en,
  }));
}

/* the template header row for a definition */
export function templateRow(
  def: TemplateDef,
  regimeId: string | null,
): Record<string, unknown> {
  return {
    code: def.code,
    version: def.version,
    status: def.status,
    regime_id: regimeId,
    country_code: def.country_code,
    tax_kind: def.tax_kind,
    name_ar: def.name_ar,
    name_en: def.name_en,
    official_form_code: def.official_form_code,
    period_months: def.period_months,
    due_date_rule: JSON.stringify(def.due_date_rule),
    penalty_rule:
      def.penalty_rule === null ? null : JSON.stringify(def.penalty_rule),
    net_payable_expr: def.net_payable_expr,
    carry_box: def.carry_box,
    checks: JSON.stringify(def.checks),
    sources: JSON.stringify(def.sources),
    notes: def.notes,
    is_system: def.is_system,
  };
}

/*
 * Installs the shipped regimes, their reference rates and the shipped
 * return templates. Idempotent: whatever exists (by code / code+version)
 * is left exactly as the owner may have edited it.
 */
export async function installSystemTemplates(
  db: Knex,
): Promise<{ regimes: number; templates: number }> {
  let regimes = 0;
  let templates = 0;
  const regimeIds = new Map<string, string>();

  for (const regime of SYSTEM_REGIMES) {
    const existing = await db('tax_regimes')
      .withSchema(S)
      .where({ code: regime.code })
      .first<{ id: string } | undefined>('id');
    let id = existing?.id;

    if (!id) {
      const [row] = await db('tax_regimes')
        .withSchema(S)
        .insert({
          code: regime.code,
          country_code: regime.country_code,
          tax_kind: regime.tax_kind,
          name_ar: regime.name_ar,
          name_en: regime.name_en,
          tax_name_ar: regime.tax_name_ar,
          tax_name_en: regime.tax_name_en,
          authority_ar: regime.authority_ar,
          authority_en: regime.authority_en,
          notes: regime.notes,
          is_system: true,
        })
        .returning<{ id: string }[]>('id');

      id = row.id;
      regimes += 1;

      for (const rate of regime.rates) {
        await db('tax_regime_rates').withSchema(S).insert({
          regime_id: id,
          code: rate.code,
          name_ar: rate.name_ar,
          name_en: rate.name_en,
          treatment: rate.treatment,
          rate_value: rate.rate_value,
          effective_from: rate.effective_from,
          source: rate.source,
        });
      }
    }

    regimeIds.set(regime.code, id);
  }

  for (const def of SYSTEM_TEMPLATES) {
    const existing = await db('tax_return_templates')
      .withSchema(S)
      .where({ code: def.code, version: def.version })
      .first<{ id: string } | undefined>('id');

    if (existing) continue;

    const [row] = await db('tax_return_templates')
      .withSchema(S)
      .insert(
        templateRow(
          def,
          def.regime_code ? (regimeIds.get(def.regime_code) ?? null) : null,
        ),
      )
      .returning<{ id: string }[]>('id');

    await db('tax_return_template_boxes')
      .withSchema(S)
      .insert(boxRows(row.id, def));
    templates += 1;
  }

  return { regimes, templates };
}
