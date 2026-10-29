import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { PUR_NUMBERING } from './purchasing.constants';
import type { PurDocType } from './purchasing.constants';

const APP = 'app';

interface SequenceRow {
  last_no: number | string;
}

/*
 * PUR — gapless document numbers (PO-000001), taken inside the
 * document's own transaction so a rolled-back document gives its number
 * back.
 */
@Injectable()
export class PurchaseNumbersService {
  async next(trx: Knex.Transaction, type: PurDocType): Promise<string> {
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
