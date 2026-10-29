/*
 * PUR — shared constants of the purchasing documents.
 */
export const PUR_DOC_TYPES = [
  'request',
  'rfq',
  'order',
  'receipt',
  'invoice',
  'return',
  'debit_note',
  'landed_cost',
] as const;

export type PurDocType = (typeof PUR_DOC_TYPES)[number];

/*
 * doc_type + number prefix of each document (gapless numbers in
 * inv_document_sequences, one counter per document type).
 */
export const PUR_NUMBERING: Record<
  PurDocType,
  { sequence: string; prefix: string }
> = {
  request: { sequence: 'PUR_PR', prefix: 'PR' },
  rfq: { sequence: 'PUR_RFQ', prefix: 'RFQ' },
  order: { sequence: 'PUR_PO', prefix: 'PO' },
  receipt: { sequence: 'PUR_GRN', prefix: 'GRN' },
  invoice: { sequence: 'PUR_INV', prefix: 'PINV' },
  return: { sequence: 'PUR_RET', prefix: 'PRT' },
  debit_note: { sequence: 'PUR_DN', prefix: 'PDN' },
  landed_cost: { sequence: 'PUR_LC', prefix: 'PLC' },
};

export const PUR_SOURCE_MODULE = 'PUR';

/* source_type written on the stock movements of the documents */
export const PUR_GRN_SOURCE_TYPE = 'pur_grn';
export const PUR_RETURN_SOURCE_TYPE = 'pur_return';

export const MONEY_DP = 4;
