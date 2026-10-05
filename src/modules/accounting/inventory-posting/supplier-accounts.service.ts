import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import { AccountsService } from '../accounts/accounts.service';
import { MappingsRepository } from '../mappings/mappings.repository';

import type { SupplierAccountRow } from './inventory-posting.types';

const APP_SCHEMA = 'app';

/*
 * Team lead decision (2026-10-01): every supplier has its own payable
 * account, created automatically under the `accounts_payable` mapping.
 */
@Injectable()
export class SupplierAccountsService {
  constructor(
    private readonly accountsService: AccountsService,
    private readonly mappingsRepository: MappingsRepository,
  ) {}

  /*
   * Returns the supplier's payable account, creating it on first use.
   * null → accounting is not set up yet (no accounts_payable mapping);
   * the account is then created on the first posted receipt.
   */
  async ensureSupplierAccount(
    trx: Knex.Transaction,
    supplier: SupplierAccountRow,
    actorUserId: string,
  ): Promise<string | null> {
    if (supplier.payable_account_id) {
      return supplier.payable_account_id;
    }

    const parentId = await this.mappingsRepository.resolveAccountId(
      'accounts_payable',
      null,
      trx,
    );

    if (!parentId) {
      return null;
    }

    const account = await this.accountsService.createChildAccount(
      trx,
      parentId,
      supplier.name,
      actorUserId,
    );

    await trx('pur_suppliers')
      .withSchema(APP_SCHEMA)
      .where({ id: supplier.id })
      .update({ payable_account_id: account.id });

    return account.id;
  }

  /*
   * Same as ensureSupplierAccount, but posting cannot continue without
   * the account → 422 ACCOUNT_MAPPING_MISSING.
   */
  async requireSupplierAccount(
    trx: Knex.Transaction,
    supplier: SupplierAccountRow,
    actorUserId: string,
  ): Promise<string> {
    const accountId = await this.ensureSupplierAccount(
      trx,
      supplier,
      actorUserId,
    );

    if (!accountId) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_MAPPING_MISSING',
        message: "No account is mapped for 'accounts_payable'.",
        mapping_key: 'accounts_payable',
      });
    }

    return accountId;
  }

  /*
   * The account keeps the supplier's name.
   */
  async renameSupplierAccount(
    trx: Knex.Transaction,
    accountId: string,
    name: string,
    actorUserId: string,
  ): Promise<void> {
    await trx('acc_accounts')
      .withSchema(APP_SCHEMA)
      .where({ id: accountId })
      .update({
        name,
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });
  }
}
