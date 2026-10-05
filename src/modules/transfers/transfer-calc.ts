import Decimal from 'decimal.js';

import type { TransferLine } from './transfers.types';

export interface LineBalance {
  issued: Decimal;
  received: Decimal;
  rejected: Decimal;
  returned: Decimal;
  writtenOff: Decimal;

  /*
   * Issued and not yet received / returned / written off.
   */
  inTransit: Decimal;

  /*
   * Rejected at receipt and still waiting for a return or a write-off.
   */
  rejectedPending: Decimal;

  /*
   * Still expected at the destination.
   */
  awaitingReceipt: Decimal;
}

/*
 * FR-TRF-013 — three-way reconciliation of one line
 * (requested / issued / received).
 */
export function lineBalance(line: TransferLine): LineBalance {
  const issued = new Decimal(line.issued_qty);
  const received = new Decimal(line.received_qty);
  const rejected = new Decimal(line.rejected_qty);
  const returned = new Decimal(line.returned_qty);
  const writtenOff = new Decimal(line.written_off_qty);

  const inTransit = issued.minus(received).minus(returned).minus(writtenOff);

  const rejectedPending = Decimal.min(
    inTransit,
    Decimal.max(rejected.minus(returned).minus(writtenOff), 0),
  );

  return {
    issued,
    received,
    rejected,
    returned,
    writtenOff,
    inTransit,
    rejectedPending,
    awaitingReceipt: inTransit.minus(rejectedPending),
  };
}
