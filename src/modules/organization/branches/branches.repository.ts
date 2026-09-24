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
      .count<{ count: string }[]>('* as count');

    return Number(result[0]?.count ?? 0);
  }

  async findAll(restaurantProfileId: string): Promise<Branch[]> {
    const knex = this.databaseService.getConnection();

    return knex<Branch>('branches')
      .withSchema('app')
      .where({
        restaurant_profile_id: restaurantProfileId,
      })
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
