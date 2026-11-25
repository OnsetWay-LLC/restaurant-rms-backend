export interface PostingRuleLine {
  /* a system account key (acc_account_mappings) ... */
  mapping_key?: string;
  /* ... or a fixed account of the rule's book */
  account_id?: string;
  /* share of the amount field, in percent (0 < weight <= 1000) */
  weight_pct: string;
  /* the named amount the weight applies to (default "amount") */
  amount_field?: string;
  description?: string;
}

export type ConditionScalar = string | number | boolean;

export type ConditionValue =
  | ConditionScalar
  | ConditionScalar[]
  | {
      gt?: number;
      gte?: number;
      lt?: number;
      lte?: number;
      ne?: ConditionScalar;
      exists?: boolean;
    };

export type RuleCondition = Record<string, ConditionValue>;

export type RuleContext = Record<string, ConditionScalar | null>;

export interface PostingRule {
  id: string;
  book_branch_id: string | null;
  event_key: string;
  name: string;
  description: string | null;
  condition_json: RuleCondition;
  composite_fields: Record<string, string[]>;
  debit_lines: PostingRuleLine[];
  credit_lines: PostingRuleLine[];
  is_active: boolean;
  activated_at: Date | null;
  version: number;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface ComputedLine {
  side: 'debit' | 'credit';
  line: PostingRuleLine;
  amount: string;
}

export interface ResolvedRuleLine {
  side: 'debit' | 'credit';
  account_id: string;
  mapping_key: string | null;
  amount: string;
  description: string | null;
}

export interface RulePreview {
  rule_id: string;
  rule_name: string;
  lines: ResolvedRuleLine[];
  total_debit: string;
  total_credit: string;
}

export interface EventCatalogItem {
  event_key: string;
  label: string;
  amount_fields: string[];
  context_fields: string[];
  /* true once the lead wired PostingRulesService.postByRule into the flow */
  wired: boolean;
  fallback: string;
}
