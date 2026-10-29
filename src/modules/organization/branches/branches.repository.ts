import { Injectable } from '@nestjs/common';

import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  AccessibleBranch,
  Branch,
  CreateBranchRecord,
  UpdateBranchRecord,
} from './branches.types';

@Injectable()
export class BranchesRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  async findById(
    id: string,
    trx?: Knex.Transaction,
  ): Promise<Branch | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Branch>('branches').withSchema('app').where({ id }).first();
  }

  async findByCode(
    restaurantProfileId: string,
    code: string,
    trx?: Knex.Transaction,
  ): Promise<Branch | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Branch>('branches')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,

        code,
      })
      .first();
  }

  async countByRestaurant(
    restaurantProfileId: string,
    trx?: Knex.Transaction,
  ): Promise<number> {
    const knex = trx ?? this.databaseService.getConnection();

    const result = await knex<Branch>('branches')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
      })
      .whereNull('archived_at')
      .count<{ count: string }[]>('* as count');

    return Number(result[0]?.count ?? 0);
  }

  /*
   * ACC-FX — a branch with journal lines keeps its currency.
   */
  async hasJournalLines(branchId: string): Promise<boolean> {
    const row: unknown = await this.databaseService
      .getConnection()
      .from('app.acc_journal_lines')
      .select('id')
      .where('branch_id', branchId)
      .first();

    return Boolean(row);
  }

  async findAll(restaurantProfileId: string): Promise<Branch[]> {
    const knex = this.databaseService.getConnection();

    return knex<Branch>('branches')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
      })
      .whereNull('archived_at')
      .orderBy('level_no', 'asc')
      .orderBy('code', 'asc');
  }

  /*
   * Runtime branch selector.
   *
   * Only IDs already resolved by the RBAC engine
   * are accepted here.
   *
   * Inactive branches are intentionally excluded from
   * the runtime selector. Administration can still use
   * GET /organization/branches to manage all branches.
   */
  async findAccessibleByIds(branchIds: string[]): Promise<AccessibleBranch[]> {
    if (branchIds.length === 0) {
      return [];
    }

    const knex = this.databaseService.getConnection();

    return knex<Branch>('branches')
      .withSchema('app')
      .select([
        'id',
        'code',
        'name',
        'is_head_office',
        'currency_code',
        'timezone_code',
        'country_code',
        'sales_channels',
        'latitude',
        'longitude',
        'status',
      ])
      .whereIn('id', branchIds)
      .where({
        status: 'active',
      })
      .orderBy('is_head_office', 'desc')
      .orderBy('code', 'asc');
  }

  async findHeadOffice(
    restaurantProfileId: string,
    trx?: Knex.Transaction,
  ): Promise<Branch | undefined> {
    const knex = trx ?? this.databaseService.getConnection();

    return knex<Branch>('branches')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,

        is_head_office: true,
      })
      .first();
  }

  /*
   * Pending_Changes A — what still lives in the branch.
   */
  async countDependents(id: string): Promise<{
    child_branches: number;
    warehouses: number;
    active_employees: number;
  }> {
    const knex = this.databaseService.getConnection();

    const count = async (query: Knex.QueryBuilder): Promise<number> => {
      const rows: unknown = await query.count('* as count');

      return Number((rows as { count: string }[])[0]?.count ?? 0);
    };

    const [childBranches, warehouses, activeEmployees] = await Promise.all([
      count(
        knex('branches')
          .withSchema('app')
          .where({ parent_branch_id: id })
          .whereNull('archived_at'),
      ),
      count(
        knex('warehouses')
          .withSchema('app')
          .where({ branch_id: id })
          .whereNull('archived_at'),
      ),
      count(
        knex('hr_employees')
          .withSchema('app')
          .where({ branch_id: id })
          .whereNot({ employment_status: 'terminated' }),
      ),
    ]);

    return {
      child_branches: childBranches,
      warehouses,
      active_employees: activeEmployees,
    };
  }

  async archive(trx: Knex.Transaction, id: string): Promise<void> {
    await trx('branches').withSchema('app').where({ id }).update({
      status: 'inactive',
      archived_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });
  }

  async create(
    data: CreateBranchRecord,
    trx?: Knex.Transaction,
  ): Promise<Branch> {
    const knex = trx ?? this.databaseService.getConnection();

    const [branch] = await knex<Branch>('branches')
      .withSchema('app')
      .insert(data)
      .returning('*');

    return branch;
  }

  /* The branch that already owns this tax / commercial number, if any. */
  async findRegistrationOwner(
    field: 'tax_registration_number' | 'commercial_registration_number',
    value: string,
    trx: Knex.Transaction,
  ): Promise<{ branch_id: string } | undefined> {
    return trx<{ branch_id: string }>('tax_branch_config')
      .withSchema('app')
      .select('branch_id')
      .where(field, value)
      .first();
  }

  async insertTaxRegistration(
    branchId: string,
    taxNumber: string,
    commercialNumber: string,
    trx: Knex.Transaction,
  ): Promise<void> {
    await trx('tax_branch_config').withSchema('app').insert({
      branch_id: branchId,
      tax_registration_number: taxNumber,
      commercial_registration_number: commercialNumber,
    });
  }

  async update(
    id: string,
    data: UpdateBranchRecord,
  ): Promise<Branch | undefined> {
    const knex = this.databaseService.getConnection();

    const [branch] = await knex<Branch>('branches')
      .withSchema('app')
      .where({ id })
      .update(data)
      .returning('*');

    return branch;
  }
}
