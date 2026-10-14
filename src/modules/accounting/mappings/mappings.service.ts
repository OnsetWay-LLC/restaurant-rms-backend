import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { Knex } from 'knex';

import { NotificationsService } from '../../notifications/notifications.service';

import { MAPPING_KEYS, MAPPING_KEY_LABELS } from '../accounting.constants';
import type { MappingKey } from '../accounting.constants';

import type { SetAccountMappingDto } from './dto/set-account-mapping.dto';

import { MappingsRepository } from './mappings.repository';

import type { AccountMappingView } from './mappings.types';

@Injectable()
export class MappingsService {
  constructor(
    private readonly mappingsRepository: MappingsRepository,
    private readonly notifications: NotificationsService,
  ) {}

  /*
   * FR-ACC-003 — every system key with its default account and branch
   * overrides. A key with default = null blocks automatic posting.
   */
  async getMappings(): Promise<AccountMappingView[]> {
    const rows = await this.mappingsRepository.findAll();

    return MAPPING_KEYS.map((key) => {
      const keyRows = rows.filter((row) => row.mapping_key === key);
      const defaultRow = keyRows.find((row) => row.branch_id === null);

      return {
        mapping_key: key,
        label: MAPPING_KEY_LABELS[key],
        default: defaultRow
          ? {
              account_id: defaultRow.account_id,
              account_code: defaultRow.account_code,
              account_name: defaultRow.account_name,
            }
          : null,
        branch_overrides: keyRows
          .filter((row) => row.branch_id !== null)
          .map((row) => ({
            branch_id: row.branch_id as string,
            account_id: row.account_id,
            account_code: row.account_code,
            account_name: row.account_name,
          })),
      };
    });
  }

  /*
   * FR-ACC-003 — PUT /accounting/account-mappings/:key
   * Applies to future postings only.
   */
  async setMapping(
    mappingKey: string,
    dto: SetAccountMappingDto,
    actorUserId: string,
  ): Promise<AccountMappingView> {
    const key = this.assertKey(mappingKey);

    const account = await this.mappingsRepository.findAccount(dto.account_id);

    if (!account) {
      throw new NotFoundException({
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Account was not found.',
      });
    }

    /*
     * accounts_payable is the parent of the per-supplier accounts
     * (team lead decision), so it may be a header account; it must be a
     * liability account. Every other key needs an active leaf.
     */
    if (key === 'accounts_payable') {
      if (!account.is_active || account.account_type !== 'liability') {
        throw new UnprocessableEntityException({
          code: 'INVALID_PAYABLE_ACCOUNT',
          message: 'accounts_payable must be an active liability account.',
        });
      }
    } else if (!account.is_active || !account.is_postable) {
      throw new UnprocessableEntityException({
        code: 'ACCOUNT_NOT_POSTABLE',
        message: 'Only active leaf accounts can be mapped.',
      });
    }

    if (dto.branch_id) {
      const branch = await this.mappingsRepository.findBranch(dto.branch_id);

      if (!branch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });
      }
    }

    await this.mappingsRepository.upsert(
      key,
      account.id,
      dto.branch_id ?? null,
      actorUserId,
    );

    await this.notifications.resolve(this.notifications.knex, {
      kind: 'account_mapping',
      id: key,
    });

    return this.getMapping(key);
  }

  /*
   * DELETE /accounting/account-mappings/:key?branch_id= — removes a
   * branch override (the branch falls back to the default account).
   */
  async deleteBranchOverride(
    mappingKey: string,
    branchId: string,
  ): Promise<AccountMappingView> {
    const key = this.assertKey(mappingKey);

    const deleted = await this.mappingsRepository.deleteBranchOverride(
      key,
      branchId,
    );

    if (deleted === 0) {
      throw new NotFoundException({
        code: 'MAPPING_NOT_FOUND',
        message: 'This branch has no override for this key.',
      });
    }

    return this.getMapping(key);
  }

  /*
   * Used by the posting service: branch override, else default.
   * Unmapped → 422 ACCOUNT_MAPPING_MISSING (BR-ACC-03).
   */
  async resolveAccountId(
    mappingKey: MappingKey,
    branchId: string | null,
    trx?: Knex.Transaction,
  ): Promise<string> {
    const accountId = await this.mappingsRepository.resolveAccountId(
      mappingKey,
      branchId,
      trx,
    );

    if (!accountId) {
      /*
       * NTF — the posting is refused; whoever configures the mappings is
       * told (own transaction, so it survives the rollback; once a day
       * per key + branch; closed when the key is mapped).
       */
      await this.notifications.notifySafe({
        type: 'accounting.mapping_missing',
        params: {
          mapping_key: mappingKey,
          mapping_label: MAPPING_KEY_LABELS[mappingKey],
        },
        entity: {
          kind: 'account_mapping',
          id: mappingKey,
          label: MAPPING_KEY_LABELS[mappingKey],
        },
        branchId,
        recipients: {
          permissions: [
            { code: 'acc.account-mapping.configure', branchId: null },
          ],
        },
        dedupeKey: `accounting.mapping_missing:${mappingKey}:${branchId ?? '-'}:${new Date().toISOString().slice(0, 10)}`,
      });

      throw new UnprocessableEntityException({
        code: 'ACCOUNT_MAPPING_MISSING',
        message: `No account is mapped for '${mappingKey}'.`,
        mapping_key: mappingKey,
      });
    }

    return accountId;
  }

  private async getMapping(key: MappingKey): Promise<AccountMappingView> {
    const all = await this.getMappings();
    const view = all.find((item) => item.mapping_key === key);

    if (!view) {
      throw new ConflictException({ code: 'MAPPING_NOT_FOUND' });
    }

    return view;
  }

  private assertKey(mappingKey: string): MappingKey {
    if (!(MAPPING_KEYS as readonly string[]).includes(mappingKey)) {
      throw new NotFoundException({
        code: 'MAPPING_KEY_NOT_FOUND',
        message: 'Unknown mapping key.',
        allowed_keys: MAPPING_KEYS,
      });
    }

    return mappingKey as MappingKey;
  }
}
