import type {
  BoxDef,
  CellSpec,
  CheckDef,
  DueDateRule,
  PenaltyRule,
  TaxKind,
  TemplateDef,
  TemplateStatus,
  Verification,
  BoxSection,
} from './tax-engine.types';

/* a row of tax_return_templates (jsonb columns arrive parsed) */
export interface TemplateRow {
  id: string;
  code: string;
  version: number;
  status: TemplateStatus;
  regime_id: string | null;
  country_code: string;
  tax_kind: TaxKind;
  name_ar: string;
  name_en: string;
  official_form_code: string | null;
  period_months: number | null;
  due_date_rule: DueDateRule;
  penalty_rule: PenaltyRule | null;
  net_payable_expr: string;
  carry_box: string | null;
  checks: CheckDef[];
  sources: string[];
  notes: string | null;
  is_system: boolean;
  cloned_from_id: string | null;
  activated_at: Date | null;
  activated_by: string | null;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date | null;
}

/* a row of tax_return_template_boxes */
export interface TemplateBoxRow {
  id: string;
  template_id: string;
  key: string;
  section: BoxSection;
  sort_order: number;
  label_ar: string;
  label_en: string;
  memo: boolean;
  official_no: string | null;
  official_ref: string | null;
  verification: Verification;
  value_spec: CellSpec | null;
  tax_spec: CellSpec | null;
  manual_group: string | null;
  help_ar: string | null;
  help_en: string | null;
}

export function rowToDef(
  row: TemplateRow,
  boxes: TemplateBoxRow[],
  regimeCode: string | null,
): TemplateDef {
  return {
    id: row.id,
    code: row.code,
    version: row.version,
    status: row.status,
    regime_code: regimeCode,
    country_code: row.country_code,
    tax_kind: row.tax_kind,
    name_ar: row.name_ar,
    name_en: row.name_en,
    official_form_code: row.official_form_code,
    period_months: row.period_months,
    due_date_rule: row.due_date_rule,
    penalty_rule: row.penalty_rule,
    net_payable_expr: row.net_payable_expr,
    carry_box: row.carry_box,
    checks: row.checks,
    boxes: [...boxes]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((b): BoxDef => ({
        key: b.key,
        section: b.section,
        sort_order: b.sort_order,
        label_ar: b.label_ar,
        label_en: b.label_en,
        memo: b.memo,
        official_no: b.official_no,
        official_ref: b.official_ref,
        verification: b.verification,
        value: b.value_spec,
        tax: b.tax_spec,
        manual_group: b.manual_group,
        help_ar: b.help_ar,
        help_en: b.help_en,
      })),
    sources: row.sources,
    notes: row.notes,
    is_system: row.is_system,
  };
}
