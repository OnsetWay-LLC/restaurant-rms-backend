import type { Knex } from 'knex';

const APP = 'app';

/*
 * Defaults used when a branch has no ses_variance_policies row.
 * ASSUMPTIONS pending the team lead's answers (amounts in branch currency).
 */
export const DEFAULT_POLICY = {
  threshold_amount: '2.0000',
  payout_approval_threshold: '50.0000',
  large_cash_in_threshold: '500.0000',
};

export const CASH_IN_REASONS = ['float_top_up', 'custody_return', 'other'];
export const CASH_OUT_REASONS = [
  'supplies_purchase',
  'safe_drop',
  'tip_payout',
  'other',
];

export interface ShiftRow {
  id: string;
  branch_id: string;
  terminal_id: string;
  business_date: string;
  status: string;
  opened_by: string;
  opened_at: Date;
  closed_by: string | null;
  closed_at: Date | null;
  client_generated_id: string | null;
}

export interface CashSessionRow {
  id: string;
  shift_id: string;
  branch_id: string;
  terminal_id: string;
  cashier_user_id: string;
  opening_float: string;
  currency_code: string;
  status: string;
  opened_at: Date;
  closed_at: Date | null;
  client_generated_id: string | null;
}

export interface CashMovementRow {
  id: string;
  cash_session_id: string;
  movement_type: string;
  amount: string;
  reason_code: string;
  reason_note: string | null;
  status: string;
  flagged_for_review: boolean;
  performed_by: string;
  performed_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  rejection_reason: string | null;
  client_generated_id: string | null;
}

export interface VarianceRow {
  id: string;
  cash_session_id: string;
  expected_amount: string;
  counted_amount: string;
  variance_amount: string;
  threshold_amount: string;
  variance_status: string;
  approved_by: string | null;
  approved_at: Date | null;
  resolution_note: string | null;
}

export interface PolicyValues {
  threshold_amount: string;
  payout_approval_threshold: string;
  large_cash_in_threshold: string;
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '23505'
  );
}

/*
 * Expected cash of a session: opening float + applied cash-in − applied
 * cash-out (+ cash sales, added when POS payments exist).
 */
export async function expectedAmount(
  db: Knex | Knex.Transaction,
  sessionId: string,
): Promise<string> {
  const result = await db.raw<{ rows: { expected: string }[] }>(
    `SELECT (s.opening_float
              + COALESCE(SUM(CASE WHEN m.movement_type = 'cash_in' THEN m.amount END), 0)
              - COALESCE(SUM(CASE WHEN m.movement_type = 'cash_out' THEN m.amount END), 0)
              + COALESCE((SELECT SUM(p.amount + p.tip_amount)
                            FROM ${APP}.pos_payments p
                           WHERE p.cash_session_id = s.id
                             AND p.method = 'cash' AND p.status = 'completed'), 0)
              + COALESCE((SELECT SUM(w.amount)
                            FROM ${APP}.crm_wallet_transactions w
                           WHERE w.cash_session_id = s.id
                             AND w.method = 'cash' AND w.tx_type = 'topup'), 0)
              - COALESCE((SELECT SUM(r.amount)
                            FROM ${APP}.pos_refunds r
                           WHERE r.cash_session_id = s.id
                             AND r.method = 'cash' AND r.status = 'completed'), 0)
            )::text AS expected
       FROM ${APP}.ses_cash_sessions s
       LEFT JOIN ${APP}.ses_cash_movements m
         ON m.cash_session_id = s.id AND m.status = 'applied' AND m.voided_at IS NULL
      WHERE s.id = ?
      GROUP BY s.id`,
    [sessionId],
  );

  return result.rows[0]?.expected ?? '0.0000';
}

export async function getPolicy(
  db: Knex | Knex.Transaction,
  branchId: string,
): Promise<PolicyValues & { is_default: boolean }> {
  const row = await db('ses_variance_policies')
    .withSchema(APP)
    .where({ branch_id: branchId })
    .select<PolicyValues[]>(
      'threshold_amount',
      'payout_approval_threshold',
      'large_cash_in_threshold',
    )
    .first();

  return row
    ? { ...row, is_default: false }
    : { ...DEFAULT_POLICY, is_default: true };
}

export async function audit(
  db: Knex | Knex.Transaction,
  event: {
    branchId: string | null;
    entityType: string;
    entityId: string | null;
    eventType: string;
    details?: unknown;
    actorUserId: string | null;
    ipAddress?: string | null;
  },
): Promise<void> {
  await db('ses_audit_events')
    .withSchema(APP)
    .insert({
      branch_id: event.branchId,
      entity_type: event.entityType,
      entity_id: event.entityId,
      event_type: event.eventType,
      details:
        event.details === undefined ? null : JSON.stringify(event.details),
      actor_user_id: event.actorUserId,
      ip_address: event.ipAddress ?? null,
    });
}
