import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { PartyAccountRef, PartyLedgerType } from './party-ledger.types';

const APP = 'app';

export interface LedgerLineRow {
  account_id: string;
  entry_id: string;
  entry_number: string;
  entry_date: string;
  entry_type: string;
  source_module: string | null;
  description: string | null;
  debit: string;
  credit: string;
}

@Injectable()
export class PartyLedgerRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /*
   * The parties that have an account in the book, with that account.
   */
  async listParties(
    type: PartyLedgerType,
    bookBranchId: string,
    partyId?: string,
  ): Promise<PartyAccountRef[]> {
    const source =
      type === 'supplier'
        ? `${APP}.acc_supplier_accounts pa
           JOIN ${APP}.pur_suppliers p ON p.id = pa.supplier_id
           JOIN ${APP}.acc_accounts a ON a.id = pa.account_id`
        : `${APP}.acc_delivery_accounts pa
           JOIN ${APP}.dlv_providers p ON p.id = pa.provider_id
           JOIN ${APP}.acc_accounts a ON a.id = pa.receivable_account_id`;
    const params: Knex.Value[] = [bookBranchId];
    let filter = '';

    if (partyId) {
      filter = 'AND p.id = ?';
      params.push(partyId);
    }

    const result = await this.knex.raw<{ rows: PartyAccountRef[] }>(
      `SELECT p.id   AS party_id,
              p.code AS code,
              p.name AS name,
              a.id   AS account_id,
              a.code AS account_code,
              a.name AS account_name
         FROM ${source}
        WHERE pa.book_branch_id = ?
          ${filter}
        ORDER BY p.name`,
      params,
    );

    return result.rows;
  }

  async ledgerLines(
    accountIds: string[],
    to: string,
  ): Promise<LedgerLineRow[]> {
    if (accountIds.length === 0) return [];

    const result = await this.knex.raw<{ rows: LedgerLineRow[] }>(
      `SELECT l.account_id,
              e.id                AS entry_id,
              e.entry_number,
              e.entry_date::text  AS entry_date,
              e.entry_type,
              e.source_module,
              COALESCE(l.description, e.description) AS description,
              l.debit::text       AS debit,
              l.credit::text      AS credit
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE e.status IN ('posted', 'reversed')
          AND l.account_id = ANY (?::uuid[])
          AND e.entry_date <= ?
        ORDER BY e.entry_date, LENGTH(e.entry_number), e.entry_number, l.line_no`,
      [accountIds, to],
    );

    return result.rows;
  }
}
