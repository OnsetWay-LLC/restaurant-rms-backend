import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { ActivationGuardService } from '../../glue/activation-guard.service';
import { NumberingGlueService } from '../../glue/numbering-glue.service';

import { PUR_NUMBERING } from './purchasing.constants';
import type { PurDocType } from './purchasing.constants';

const APP = 'app';

interface SequenceRow {
  last_no: number | string;
}

/* Z1_GLUE: the documents that take their number from the central numbering settings */
const CENTRAL_DOC_TYPE: Partial<Record<PurDocType, string>> = {
  request: 'pur_request',
  order: 'pur_order',
  receipt: 'pur_receipt',
  invoice: 'pur_invoice',
};

/*
 * PUR — gapless document numbers (PO-000001), taken inside the
 * document's own transaction so a rolled-back document gives its number
 * back.
 */
@Injectable()
export class PurchaseNumbersService {
  constructor(
    private readonly numberingGlue: NumberingGlueService,
    private readonly activationGuard: ActivationGuardService,
  ) {}

  /*
   * Z1_GLUE: `branchId` (the document's branch) lets the activation guard
   * refuse a branch whose PUR module is not active; the central numbering
   * settings apply while glue_settings.numbering_central is on.
   */
  async next(
    trx: Knex.Transaction,
    type: PurDocType,
    branchId?: string | null,
  ): Promise<string> {
    await this.activationGuard.assert(branchId, 'PUR', null, trx);

    const docType = CENTRAL_DOC_TYPE[type];

    if (docType) {
      return this.numberingGlue.issue(trx, docType, null, () =>
        this.legacyNext(trx, type),
      );
    }

    return this.legacyNext(trx, type);
  }

  private async legacyNext(
    trx: Knex.Transaction,
    type: PurDocType,
  ): Promise<string> {
    const { sequence, prefix } = PUR_NUMBERING[type];

    const result = await trx.raw<{ rows: SequenceRow[] }>(
      `
      INSERT INTO ${APP}.inv_document_sequences (doc_type, branch_key, last_no)
      VALUES (?, 'ALL', 1)
      ON CONFLICT (doc_type, branch_key)
      DO UPDATE SET last_no = ${APP}.inv_document_sequences.last_no + 1
      RETURNING last_no
      `,
      [sequence],
    );

    return `${prefix}-${String(Number(result.rows[0]?.last_no ?? 1)).padStart(6, '0')}`;
  }
}
