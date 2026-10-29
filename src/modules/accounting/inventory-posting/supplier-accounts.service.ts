import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { AccountsService } from '../accounts/accounts.service';
import { BooksService } from '../books/books.service';
import { MappingsRepository } from '../mappings/mappings.repository';
import { MappingsService } from '../mappings/mappings.service';

import type { SupplierAccountRow } from './inventory-posting.types';

const APP_SCHEMA = 'app';

/*
 * Team lead decision (2026-10-01): every supplier has its own payable
 * account, created automatically beside the `accounts_payable` account.
 * ACC-ENT: one account per book that receives from the supplier
 * (acc_supplier_accounts); pur_suppliers.payable_account_id keeps the
 * mother's one.
 */
@Injectable()
export class SupplierAccountsService {
  constructor(
    private readonly accountsService: AccountsService,
    private readonly mappingsRepository: MappingsRepository,
    private readonly mappingsService: MappingsService,
    private readonly booksService: BooksService,
  ) {}

  /*
   * When the supplier is created: the mother's account, if the mother's
   * chart is set up (otherwise it is created on the first receipt).
   */
  async ensureSupplierAccount(
    trx: Knex.Transaction,
    supplier: SupplierAccountRow,
    actorUserId: string,
  ): Promise<string | null> {
    const mother = await this.booksService.motherBranchIdOrNull(trx);

    if (!mother || !(await this.booksService.findBook(mother, trx))) {
      return null;
    }

    const payable = await this.mappingsRepository.resolveAccountId(
      'accounts_payable',
      mother,
      trx,
    );

    if (!payable) return null;

    return this.accountIn(trx, supplier, mother, payable, actorUserId);
  }

  /*
   * The supplier's payable account in a book (created on first use).
   * Unmapped accounts_payable → 422 ACCOUNT_MAPPING_MISSING.
   */
  async requireSupplierAccount(
    trx: Knex.Transaction,
    supplier: SupplierAccountRow,
    bookBranchId: string,
    actorUserId: string,
  ): Promise<string> {
    const payable = await this.mappingsService.resolveAccountId(
      'accounts_payable',
      bookBranchId,
      trx,
    );

    return this.accountIn(trx, supplier, bookBranchId, payable, actorUserId);
  }

  /*
   * The accounts keep the supplier's name.
   */
  async renameSupplierAccount(
    trx: Knex.Transaction,
    supplierId: string,
    name: string,
    actorUserId: string,
  ): Promise<void> {
    await trx('acc_accounts')
      .withSchema(APP_SCHEMA)
      .whereIn(
        'id',
        trx('acc_supplier_accounts')
          .withSchema(APP_SCHEMA)
          .select('account_id')
          .where({ supplier_id: supplierId }),
      )
      .update({
        name,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });
  }

  /*
   * The supplier's account ids in every book (deleted with an unused
   * supplier).
   */
  async accountIdsOf(
    trx: Knex.Transaction,
    supplierId: string,
  ): Promise<string[]> {
    const rows = await trx('acc_supplier_accounts')
      .withSchema(APP_SCHEMA)
      .select<{ account_id: string }[]>('account_id')
      .where({ supplier_id: supplierId });

    return rows.map((row) => row.account_id);
  }

  private async accountIn(
    trx: Knex.Transaction,
    supplier: SupplierAccountRow,
    bookBranchId: string,
    payableAccountId: string,
    actorUserId: string,
  ): Promise<string> {
    const existing = await trx('acc_supplier_accounts')
      .withSchema(APP_SCHEMA)
      .select<{ account_id: string }[]>('account_id')
      .where({ supplier_id: supplier.id, book_branch_id: bookBranchId })
      .first();

    if (existing) return existing.account_id;

    const account = await this.accountsService.createSiblingAccount(
      trx,
      payableAccountId,
      supplier.name,
      actorUserId,
    );

    await trx('acc_supplier_accounts').withSchema(APP_SCHEMA).insert({
      supplier_id: supplier.id,
      book_branch_id: bookBranchId,
      account_id: account.id,
    });

    const mother = await this.booksService.motherBranchIdOrNull(trx);

    if (bookBranchId === mother) {
      await trx('pur_suppliers')
        .withSchema(APP_SCHEMA)
        .where({ id: supplier.id })
        .update({ payable_account_id: account.id });
    }

    return account.id;
  }
}
