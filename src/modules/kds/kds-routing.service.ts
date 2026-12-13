import { Injectable } from '@nestjs/common';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import { KdsPrintRouterService } from './kds-print-router.service';
import {
  defaultRouting,
  invalidRouting,
  loadRouting,
  validateRouting,
} from './kds-routing';
import { APP } from './kds.types';

const SCENARIOS = ['new', 'meal', 'addition', 'void', 'online', 'fault'];

/* R1 / R2 / R3: how a branch prints its kitchen orders */
@Injectable()
export class KdsRoutingService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly router: KdsPrintRouterService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* a branch with no saved row gets the defaults and updated_at null */
  async get(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    return loadRouting(this.db(), branchId);
  }

  /*
   * Only the fields that were sent change. A PUT is naturally repeatable, so
   * the Idempotency-Key header needs no extra storage.
   */
  async put(body: Record<string, unknown>, scope: DataScope, userId: string) {
    const branchId = body.branch_id;

    if (typeof branchId !== 'string')
      throw invalidRouting('branch_id', 'branch_id is required.');

    assertBranchInScope(scope, branchId);

    const current = await loadRouting(this.db(), branchId);
    const { merged } = await validateRouting(
      this.db(),
      branchId,
      current,
      body,
    );
    const row = { ...merged } as Record<string, unknown>;

    delete row.updated_at;

    await this.db()('kds_print_routing')
      .withSchema(APP)
      .insert({ ...row, updated_by: userId, updated_at: new Date() })
      .onConflict('branch_id')
      .merge();

    return loadRouting(this.db(), branchId);
  }

  /* R3: queue a test order with the routing as it is on screen (nothing is saved) */
  async testPrint(
    body: Record<string, unknown>,
    scope: DataScope,
    userId: string,
  ) {
    const branchId = body.branch_id;

    if (typeof branchId !== 'string')
      throw invalidRouting('branch_id', 'branch_id is required.');

    assertBranchInScope(scope, branchId);

    const scenario = typeof body.scenario === 'string' ? body.scenario : '';

    if (!SCENARIOS.includes(scenario))
      throw invalidRouting('scenario', 'Unknown test scenario.');

    const sent =
      typeof body.routing === 'object' &&
      body.routing !== null &&
      !Array.isArray(body.routing)
        ? (body.routing as Record<string, unknown>)
        : {};
    const saved = await loadRouting(this.db(), branchId);
    const { merged } = await validateRouting(
      this.db(),
      branchId,
      saved ?? defaultRouting(branchId),
      sent,
    );
    const jobs = await this.db().transaction((trx) =>
      this.router.enqueueTest(trx, branchId, scenario, merged, userId),
    );

    return {
      status: 'queued',
      test: true,
      scenario,
      jobs: jobs.length,
      job_ids: jobs,
    };
  }

  /* the newest change of anything that decides how a branch prints (SSE print_routing) */
  async stamp(branchId: string): Promise<string | null> {
    const row = await this.db().raw<{
      rows: { m: Date | null }[];
    }>(
      `SELECT greatest(
         (SELECT max(updated_at) FROM ${APP}.kds_print_routing WHERE branch_id = ?),
         (SELECT max(updated_at) FROM ${APP}.kds_printers WHERE branch_id = ?),
         (SELECT max(updated_at) FROM ${APP}.kds_station_settings WHERE branch_id = ?)
       ) AS m`,
      [branchId, branchId, branchId],
    );
    const m = row.rows[0]?.m;

    return m ? new Date(m).toISOString() : null;
  }
}
