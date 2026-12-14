/*
 * NTF — the catalog of notification types (frontend contract 2026-10-14).
 * The frontend has a sentence for each type in every language; a new
 * type must be told to the frontend before it is used.
 */
export const NOTIFICATION_CATEGORIES = [
  'approvals',
  'my_requests',
  'attendance',
  'payroll',
  'performance',
  'documents',
  'inventory',
  'transfers',
  'accounting',
  'security',
  'announcements',
  'menu',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const NOTIFICATION_PRIORITIES = ['urgent', 'action', 'info'] as const;
export type NotificationPriority = (typeof NOTIFICATION_PRIORITIES)[number];

interface TypeDef {
  category: NotificationCategory;
  priority: NotificationPriority;
}

const t = (
  category: NotificationCategory,
  priority: NotificationPriority,
): TypeDef => ({ category, priority });

export const NOTIFICATION_TYPES: Record<string, TypeDef> = {
  /* the employee */
  'leave.approved': t('my_requests', 'info'),
  'leave.rejected': t('my_requests', 'info'),
  'leave.converted_to_deduction': t('my_requests', 'action'),
  'short_leave.approved': t('my_requests', 'info'),
  'short_leave.rejected': t('my_requests', 'info'),
  'correction.approved': t('my_requests', 'info'),
  'correction.rejected': t('my_requests', 'info'),
  'swap.requested_to_me': t('my_requests', 'action'),
  'swap.peer_accepted': t('my_requests', 'info'),
  'swap.peer_rejected': t('my_requests', 'info'),
  'swap.approved': t('my_requests', 'info'),
  'swap.rejected': t('my_requests', 'info'),
  'swap.cancelled': t('my_requests', 'info'),
  'advance.approved': t('my_requests', 'info'),
  'advance.rejected': t('my_requests', 'info'),
  'advance.disbursed': t('my_requests', 'info'),
  'advance.installment_deducted': t('payroll', 'info'),
  'discipline.penalty_applied': t('payroll', 'info'),
  'discipline.incentive_added': t('payroll', 'info'),
  'payroll.payslip_ready': t('payroll', 'info'),
  'performance.review_received': t('performance', 'action'),
  'attendance.absence_recorded': t('attendance', 'action'),
  'attendance.late_today': t('attendance', 'info'),
  'attendance.monthly_sheet_ready': t('attendance', 'info'),
  'attendance.shift_changed': t('attendance', 'info'),
  'attendance.shift_assigned': t('attendance', 'info'),
  'attendance.shift_starting': t('attendance', 'action'),
  'attendance.missing_checkout': t('attendance', 'action'),
  'documents.my_expiring': t('documents', 'action'),
  'security.new_login': t('security', 'urgent'),
  'security.password_changed': t('security', 'urgent'),
  'security.mfa_enabled': t('security', 'urgent'),
  'security.mfa_disabled': t('security', 'urgent'),
  'security.role_assigned': t('security', 'info'),
  'security.role_revoked': t('security', 'info'),
  /* approvals */
  'leave.pending_manager': t('approvals', 'action'),
  'leave.pending_hr': t('approvals', 'action'),
  'short_leave.pending': t('approvals', 'action'),
  'correction.pending': t('approvals', 'action'),
  'overtime.pending': t('approvals', 'action'),
  'swap.pending_manager': t('approvals', 'action'),
  'advance.pending_manager': t('approvals', 'action'),
  'advance.pending_hr': t('approvals', 'action'),
  'advance.pending_disbursement': t('approvals', 'action'),
  'discipline.pending': t('approvals', 'action'),
  'monthly_sheet.pending': t('approvals', 'action'),
  'payroll.pending_approval': t('approvals', 'action'),
  'journal_entry.pending': t('approvals', 'action'),
  'inventory.count_pending': t('approvals', 'action'),
  'inventory.voucher_pending': t('approvals', 'action'),
  'transfer.pending_approval': t('approvals', 'action'),
  'tax.exemption_pending': t('approvals', 'action'),
  'recipe.approval_pending': t('approvals', 'action'),
  'recipe.substitute_pending': t('approvals', 'action'),
  'approvals.overdue_digest': t('approvals', 'action'),
  /* management and HR */
  'performance.acknowledged': t('performance', 'info'),
  'payroll.returned': t('payroll', 'action'),
  'payroll.approved': t('payroll', 'info'),
  'payroll.calculation_problem': t('payroll', 'urgent'),
  'payroll.bank_file_ready': t('payroll', 'info'),
  'documents.expiring': t('documents', 'action'),
  'documents.expired': t('documents', 'action'),
  'documents.contract_ending': t('documents', 'action'),
  'hr.probation_ending': t('documents', 'action'),
  'hr.user_not_linked': t('documents', 'info'),
  'attendance.absent_today': t('attendance', 'action'),
  /* inventory, transfers, accounting */
  'inventory.reorder_needed': t('inventory', 'action'),
  'inventory.out_of_stock': t('inventory', 'urgent'),
  'inventory.batch_expiring': t('inventory', 'action'),
  'inventory.batch_expired': t('inventory', 'urgent'),
  'inventory.warehouse_frozen': t('inventory', 'info'),
  'transfer.shipped_to_me': t('transfers', 'action'),
  'transfer.received': t('transfers', 'info'),
  'transfer.variance_to_classify': t('transfers', 'action'),
  'transfer.recalled': t('transfers', 'info'),
  'transfer.reversed': t('transfers', 'info'),
  'transfer.approved': t('transfers', 'info'),
  'transfer.rejected': t('transfers', 'info'),
  'journal_entry.approved': t('accounting', 'info'),
  'journal_entry.rejected': t('accounting', 'info'),
  'tax.exemption_approved': t('my_requests', 'info'),
  'recipe.approved': t('my_requests', 'info'),
  'recipe.rejected': t('my_requests', 'info'),
  'recipe.substitute_approved': t('my_requests', 'info'),
  'recipe.substitute_rejected': t('my_requests', 'info'),
  /* APR — configurable approvals (2026-10-26) */
  'inventory.voucher_rejected': t('my_requests', 'info'),
  'inventory.count_rejected': t('my_requests', 'info'),
  /* PUR — purchasing (2026-10-27): every status change of a document */
  'pur.approval_needed': t('approvals', 'action'),
  'pur.document_status': t('my_requests', 'info'),
  'pur.invoice_blocked': t('accounting', 'action'),
  /* menu (frontend issue 2.8) */
  'menu.item_suspended': t('menu', 'action'),
  'menu.item_resumed': t('menu', 'info'),
  'tax.exemption_rejected': t('my_requests', 'info'),
  'accounting.period_closing': t('accounting', 'info'),
  'accounting.period_closed': t('accounting', 'info'),
  'accounting.mapping_missing': t('accounting', 'urgent'),
  'accounting.fx_fetch_failed': t('accounting', 'urgent'),
  'accounting.fx_rate_missing': t('accounting', 'action'),
  /* ORG governance (N6_ORG, 2026-11-09) */
  'org.account_request.pending': t('approvals', 'action'),
  'org.account_request.escalated': t('approvals', 'urgent'),
  'org.account_request.decided': t('my_requests', 'info'),
  'org.policy_override.pending': t('approvals', 'action'),
  'org.policy_override.decided': t('my_requests', 'info'),
  'org.activation.expiring': t('accounting', 'action'),
  'org.activation.expired': t('accounting', 'urgent'),
  'org.tax_identity.expiring': t('accounting', 'action'),
  'org.intercompany.variance': t('accounting', 'action'),
  /* POS gaps (2026-11-02): cheques */
  'pos.cheque_bounced': t('accounting', 'urgent'),
  'pos.cheque_due': t('accounting', 'action'),
  /* Z2_FIN: hierarchical period close (BR-ORG-13 / 14) */
  'org.period.branch_closed': t('accounting', 'info'),
  'org.period.reopened': t('accounting', 'action'),
  'org.period.reopen_overdue': t('accounting', 'urgent'),
  /* POS wave (W2_POS): a kitchen change nobody acknowledged */
  'pos.kitchen_change_unacked': t('approvals', 'urgent'),
  /* QLT (K4_QLT): unified quality alerts and approvals */
  'qlt.alert_critical': t('inventory', 'urgent'),
  'qlt.alert_warning': t('inventory', 'action'),
  'qlt.alert_info': t('inventory', 'info'),
  'qlt.approval_pending': t('approvals', 'action'),
  'qlt.approval_result': t('my_requests', 'info'),
  /* RTG (N4_RET_RTG): a low customer rating */
  'rtg.low_rating': t('performance', 'urgent'),
  'rtg.low_item_rating': t('performance', 'action'),
  /* administration and security (owner) */
  'security.account_locked': t('security', 'urgent'),
  'security.user_created': t('security', 'info'),
  'security.role_changed': t('security', 'info'),
  /* Central Activation: limit-request quotes, renewals, ... */
  'subscription.notice': t('announcements', 'info'),
  'announcement.published': t('announcements', 'info'),
};

/*
 * inventory.warehouse_frozen goes to the people whose work on the
 * warehouse is blocked (vouchers and transfers).
 */
export const WAREHOUSE_FROZEN_RECIPIENTS = [
  'inv.voucher.create',
  'trf.goods_issue.create',
  'trf.goods_receipt.create',
];

/*
 * Cannot be switched off: the payslip, every security type and every
 * urgent type.
 */
export function isLockedType(type: string): boolean {
  const def = NOTIFICATION_TYPES[type];

  return (
    type === 'payroll.payslip_ready' ||
    type.startsWith('security.') ||
    def?.priority === 'urgent'
  );
}

export function lockedTypesOf(category: NotificationCategory): string[] {
  return Object.entries(NOTIFICATION_TYPES)
    .filter(([type, def]) => def.category === category && isLockedType(type))
    .map(([type]) => type);
}

export function typesOf(category: NotificationCategory): string[] {
  return Object.entries(NOTIFICATION_TYPES)
    .filter(([, def]) => def.category === category)
    .map(([type]) => type);
}
