import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

import {
  CreateWarehouseSupplyLinkRecord,
  WarehouseSupplyLink,
} from './warehouse-supply-links.types';

export type WarehouseSupplyLinkScopeRow = WarehouseSupplyLink & {
  source_branch_id: string | null;
  target_branch_id: string | null;
};

@Injectable()
export class WarehouseSupplyLinksRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  findById(id: string): Promise<WarehouseSupplyLink | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<WarehouseSupplyLink>('warehouse_supply_links')
      .withSchema('app')
      .where({ id })
      .first();
  }

  findBySourceAndTarget(
    sourceWarehouseId: string,
    targetWarehouseId: string,
  ): Promise<WarehouseSupplyLink | undefined> {
    const knex = this.databaseService.getConnection();

    return knex<WarehouseSupplyLink>('warehouse_supply_links')
      .withSchema('app')
      .where({
        source_warehouse_id: sourceWarehouseId,
        target_warehouse_id: targetWarehouseId,
      })
      .first();
  }

  findAll(): Promise<WarehouseSupplyLink[]> {
    const knex = this.databaseService.getConnection();

    return knex<WarehouseSupplyLink>('warehouse_supply_links')
      .withSchema('app')
      .orderBy('priority', 'asc')
      .orderBy('created_at', 'asc');
  }

  findAllWithWarehouseScopes(): Promise<WarehouseSupplyLinkScopeRow[]> {
    const knex = this.databaseService.getConnection();

    return knex('warehouse_supply_links as link')
      .withSchema('app')
      .innerJoin(
        'warehouses as source',
        'source.id',
        'link.source_warehouse_id',
      )
      .innerJoin(
        'warehouses as target',
        'target.id',
        'link.target_warehouse_id',
      )
      .select(
        'link.*',
        'source.branch_id as source_branch_id',
        'target.branch_id as target_branch_id',
      )
      .orderBy('link.priority', 'asc')
      .orderBy('link.created_at', 'asc');
  }

  async create(
    data: CreateWarehouseSupplyLinkRecord,
  ): Promise<WarehouseSupplyLink> {
    const knex = this.databaseService.getConnection();

    const [link] = await knex<WarehouseSupplyLink>('warehouse_supply_links')
      .withSchema('app')
      .insert(data)
      .returning('*');

    return link;
  }
}
