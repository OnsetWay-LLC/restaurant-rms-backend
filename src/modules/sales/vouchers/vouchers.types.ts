export interface ReceiptRow {
  id: string;
  branch_id: string;
  voucher_no: string;
  voucher_type_id: string;
  customer_id: string;
  voucher_date: string;
  amount: string;
  currency_code: string;
  payment_method: string;
  status: string;
  reference: string | null;
  notes: string | null;
  cheque_no: string | null;
  cheque_bank: string | null;
  cheque_drawer: string | null;
  cheque_due_date: string | null;
  cheque_status: string | null;
  is_reversal: boolean;
  reverses_voucher_id: string | null;
  reversed_by: string | null;
  client_generated_id: string | null;
  journal_entry_id: string | null;
  posted_at: Date | null;
  posted_by: string | null;
  voided_at: Date | null;
  voided_by: string | null;
  void_reason: string | null;
  void_approved_by: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
}

export interface ChequeEventRow {
  id: string;
  receipt_voucher_id: string;
  from_status: string | null;
  to_status: string;
  actor_user_id: string;
  note: string | null;
  journal_entry_id: string | null;
  created_at: Date;
}

export interface PaymentVoucherRow {
  id: string;
  branch_id: string;
  voucher_no: string;
  voucher_type_id: string;
  customer_id: string;
  voucher_date: string;
  amount: string;
  currency_code: string;
  payment_method: string;
  reason: string;
  reference: string | null;
  credit_note_id: string | null;
  status: string;
  is_reversal: boolean;
  reverses_voucher_id: string | null;
  reversed_by: string | null;
  client_generated_id: string | null;
  journal_entry_id: string | null;
  submitted_at: Date | null;
  approved_by: string | null;
  approved_at: Date | null;
  posted_at: Date | null;
  posted_by: string | null;
  voided_at: Date | null;
  voided_by: string | null;
  void_reason: string | null;
  void_approved_by: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
}
