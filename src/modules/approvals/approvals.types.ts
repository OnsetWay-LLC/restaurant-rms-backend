import type { AuthorizationAssignment } from '../../auth/authorization/authorization.types';

export const APPROVAL_DOCUMENT_TYPES = [
  'inv_voucher',
  'trf_transfer',
  'inv_stock_count',
  'pur_request',
  'pur_order',
  'pur_invoice',
] as const;
export type ApprovalDocumentType = (typeof APPROVAL_DOCUMENT_TYPES)[number];

export const APPROVAL_DECISIONS = ['approved', 'rejected'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export type ApprovalMatchedBy = 'user' | 'role' | 'permission';

/*
 * policy     → the owner's levels decide who signs.
 * none       → the owner said no approval is needed.
 * permission → no policy row: the module's old rule (one level, by the
 *              module's approve permission; vouchers post directly).
 */
export type ApprovalMode = 'policy' | 'none' | 'permission';

export interface ApprovalPolicyRow {
  id: string;
  document_type: ApprovalDocumentType;
  voucher_type_id: string | null;
  requires_approval: boolean;
  notes: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface ApprovalLevelRow {
  id: string;
  policy_id: string;
  level_no: number;
  name: string | null;
  role_codes: string[];
  user_ids: string[];
  /*
   * FR-TRF-004 — value tier (pg numeric → string). The level applies to
   * a document whose amount is >= min_amount and < max_amount; both
   * null = always.
   */
  min_amount?: string | null;
  max_amount?: string | null;
  /*
   * FR-TRF-005 — run-time levels added by a module (not stored in
   * apr_policy_levels): the roles are matched in this branch instead of
   * the document branch, or by a module permission.
   */
  scope_branch_id?: string | null;
  permission_code?: string | null;
}

export interface ApprovalLevelView extends ApprovalLevelRow {
  users: { id: string; username: string; full_name: string }[];
}

export interface ApprovalPolicy extends ApprovalPolicyRow {
  voucher_type_code: string | null;
  voucher_type_name: string | null;
  levels: ApprovalLevelView[];
}

export interface ApprovalDecisionRow {
  id: string;
  document_type: ApprovalDocumentType;
  document_id: string;
  document_number: string | null;
  branch_id: string | null;
  round_no: number;
  level_no: number;
  total_levels: number;
  level_name: string | null;
  decision: ApprovalDecision;
  is_final: boolean;
  reason: string | null;
  matched_by: ApprovalMatchedBy;
  matched_role_code: string | null;
  actor_user_id: string;
  actor_username: string;
  actor_full_name: string;
  actor_email: string | null;
  actor_role_codes: string[];
  session_id: string | null;
  device_id: string | null;
  ip_address: string | null;
  created_at: Date;
}

/*
 * The document being signed, as each module describes it.
 */
export interface ApprovalDocument {
  type: ApprovalDocumentType;
  id: string;
  number: string;
  branchId: string | null;
  voucherTypeId?: string | null;
  /* created_by / submitted_by — they cannot sign their own document */
  requesterIds: (string | null)[];
  /*
   * FR-TRF-004 / 005 — optional: the document value (picks the value
   * tiers of the policy) and levels the module requires on top of the
   * policy. Documents that send neither behave as before.
   */
  amount?: string | null;
  extraLevels?: ApprovalLevelRow[];
}

/*
 * Who clicks approve / reject: the signature is taken from here.
 */
export interface ApprovalActor {
  userId: string;
  username: string;
  fullName: string;
  email: string | null;
  sessionId: string | null;
  deviceId: string | null;
  ipAddress: string | null;
  assignments: AuthorizationAssignment[];
}

export interface ResolvedPolicy {
  mode: ApprovalMode;
  policy: ApprovalPolicyRow | null;
  levels: ApprovalLevelRow[];
}

export interface SignResult {
  decision: ApprovalDecision;
  level_no: number;
  total_levels: number;
  /* approved and no level left → the module moves the stock now */
  is_final: boolean;
  next_level: ApprovalLevelRow | null;
}

export interface DocumentApprovalLevel {
  level_no: number;
  name: string | null;
  role_codes: string[];
  users: { id: string; username: string; full_name: string }[];
  status: 'signed' | 'current' | 'waiting';
  signature: ApprovalDecisionRow | null;
}

export interface DocumentApprovalState {
  mode: ApprovalMode;
  requires_approval: boolean;
  round_no: number;
  total_levels: number;
  current_level: number | null;
  levels: DocumentApprovalLevel[];
  /* every signature of the document, all rounds, oldest first */
  history: ApprovalDecisionRow[];
}

export interface ApprovalInboxRow {
  document_type: ApprovalDocumentType;
  document_id: string;
  document_number: string;
  branch_id: string | null;
  branch_name: string | null;
  voucher_type_id: string | null;
  created_by: string | null;
  created_by_name: string | null;
  submitted_by: string | null;
  submitted_by_name: string | null;
  submitted_at: Date | null;
  level_no: number;
  total_levels: number;
  level_name: string | null;
}

export interface PendingDocumentRow {
  document_type: ApprovalDocumentType;
  document_id: string;
  document_number: string;
  branch_id: string | null;
  branch_name: string | null;
  voucher_type_id: string | null;
  created_by: string | null;
  created_by_name: string | null;
  submitted_by: string | null;
  submitted_by_name: string | null;
  submitted_at: Date | null;
}
