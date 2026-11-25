import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { first, many, S } from '../delivery.db';
import { fail, m4 } from '../ops/ops.common';

import type { RunMenuSyncDto } from './dto/plat.dto';
import type { MenuItemPayload } from './plat.adapters';
import type { ProviderConfigRow } from './plat.types';
import { PlatOutboundService } from './plat-outbound.service';

interface MappingRow {
  id: string;
  branch_id: string | null;
  provider_code: string;
  provider_name: string | null;
}

interface ComponentRow {
  mapping_id: string;
  menu_item_id: string | null;
  combo_id: string | null;
}

export interface MenuSyncItem extends MenuItemPayload {
  reason: string | null;
}

export interface MenuSyncResult {
  provider_id: string;
  branch_id: string;
  mode: 'availability' | 'full';
  items_total: number;
  items_queued: number;
  queue_ids: string[];
}

const CHUNK = 100;

/*
 * Item "86" sync: a platform item is available when every menu item behind
 * its mapping is active, belongs to the branch and has no open suspension
 * (manual 86 or the automatic one from the recipes stock check).
 */
@Injectable()
export class PlatMenuSyncService {
  private readonly lastRun = new Map<string, number>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly outbound: PlatOutboundService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  async compute(providerId: string, branchId: string): Promise<MenuSyncItem[]> {
    const mappings = await many<MappingRow>(
      this.db
        .from(`${S}.dlv_menu_mappings`)
        .select('id', 'branch_id', 'provider_code', 'provider_name')
        .where({ provider_id: providerId, kind: 'item', status: 'active' })
        .where((w) => {
          void w.where('branch_id', branchId).orWhereNull('branch_id');
        }),
    );

    if (mappings.length === 0) return [];

    const byCode = new Map<string, MappingRow>();

    for (const m of mappings) {
      const current = byCode.get(m.provider_code);

      if (!current || (current.branch_id === null && m.branch_id !== null))
        byCode.set(m.provider_code, m);
    }

    const chosen = [...byCode.values()];
    const components = await many<ComponentRow>(
      this.db
        .from(`${S}.dlv_menu_mapping_items`)
        .select('mapping_id', 'menu_item_id', 'combo_id')
        .whereIn(
          'mapping_id',
          chosen.map((m) => m.id),
        ),
    );
    const itemIds = [
      ...new Set(
        components.flatMap((c) => (c.menu_item_id ? [c.menu_item_id] : [])),
      ),
    ];
    const comboIds = [
      ...new Set(components.flatMap((c) => (c.combo_id ? [c.combo_id] : []))),
    ];
    const unavailable = new Map<string, string>();

    if (itemIds.length > 0) {
      const inactive = await many<{
        id: string;
        status: string;
        branch_id: string | null;
      }>(
        this.db
          .from(`${S}.mnu_items`)
          .select('id', 'status', 'branch_id')
          .whereIn('id', itemIds),
      );

      for (const i of inactive) {
        if (i.status !== 'active') unavailable.set(i.id, `item ${i.status}`);
        else if (i.branch_id !== null && i.branch_id !== branchId)
          unavailable.set(i.id, 'item of another branch');
      }

      const suspended = await many<{ item_id: string }>(
        this.db
          .from(`${S}.mnu_item_suspensions`)
          .select('item_id')
          .where({ branch_id: branchId })
          .whereNull('ended_at')
          .whereIn('item_id', itemIds),
      );

      for (const s of suspended) unavailable.set(s.item_id, 'item 86');
    }

    if (comboIds.length > 0) {
      const combos = await many<{ id: string; status: string }>(
        this.db
          .from(`${S}.mnu_combos`)
          .select('id', 'status')
          .whereIn('id', comboIds),
      );

      for (const c of combos) {
        if (c.status !== 'active') unavailable.set(c.id, `combo ${c.status}`);
      }
    }

    const prices = await this.prices(providerId, branchId);

    return chosen.map((m) => {
      const parts = components.filter((c) => c.mapping_id === m.id);
      const blocked = parts
        .map((c) => unavailable.get(c.menu_item_id ?? c.combo_id ?? ''))
        .find((r): r is string => r !== undefined);
      const single = parts.length === 1 ? parts[0].menu_item_id : null;

      return {
        code: m.provider_code,
        name: m.provider_name,
        available: parts.length > 0 && blocked === undefined,
        price: single ? (prices.get(single) ?? null) : null,
        reason:
          parts.length === 0 ? 'mapping has no components' : (blocked ?? null),
      };
    });
  }

  private async prices(
    providerId: string,
    branchId: string,
  ): Promise<Map<string, string>> {
    const rows = await many<{
      menu_item_id: string;
      price: string;
      branch_id: string | null;
    }>(
      this.db
        .from(`${S}.dlv_price_list_items as i`)
        .join(`${S}.dlv_price_lists as l`, 'l.id', 'i.price_list_id')
        .select('i.menu_item_id', 'i.price', 'l.branch_id')
        .where({ 'l.provider_id': providerId, 'l.status': 'published' })
        .where((w) => {
          void w.where('l.branch_id', branchId).orWhereNull('l.branch_id');
        }),
    );
    const out = new Map<string, { price: string; own: boolean }>();

    for (const r of rows) {
      const current = out.get(r.menu_item_id);
      const own = r.branch_id !== null;

      if (!current || (own && !current.own))
        out.set(r.menu_item_id, { price: m4(r.price), own });
    }

    return new Map([...out.entries()].map(([k, v]) => [k, v.price]));
  }

  async state(providerId: string, branchId: string) {
    return many<Record<string, unknown>>(
      this.db
        .from(`${S}.dlvp_menu_sync_state`)
        .select('*')
        .where({ provider_id: providerId, branch_id: branchId })
        .orderBy('provider_code'),
    );
  }

  async sync(
    providerId: string,
    branchId: string,
    full: boolean,
    userId: string | null,
  ): Promise<MenuSyncResult> {
    const cfg = await first<ProviderConfigRow>(
      this.db
        .from(`${S}.dlvp_provider_configs`)
        .select('*')
        .where({ provider_id: providerId }),
    );

    if (!cfg || !cfg.enabled) {
      return fail(
        'DLV_PLAT_ADAPTER_DISABLED',
        'The adapter of this provider is not configured or not enabled.',
      );
    }

    const link = await first<{ external_store_id: string | null }>(
      this.db
        .from(`${S}.dlv_provider_branches`)
        .select('external_store_id')
        .where({
          provider_id: providerId,
          branch_id: branchId,
          is_active: true,
        }),
    );

    if (!link?.external_store_id) {
      return fail(
        'DLV_PROVIDER_BRANCH_NOT_LINKED',
        'The branch is not linked to a platform store (external_store_id).',
      );
    }

    const items = await this.compute(providerId, branchId);
    const known = new Map(
      (
        await many<{ provider_code: string; available: boolean }>(
          this.db
            .from(`${S}.dlvp_menu_sync_state`)
            .select('provider_code', 'available')
            .where({ provider_id: providerId, branch_id: branchId }),
        )
      ).map((r) => [r.provider_code, r.available]),
    );
    const changed = full
      ? items
      : items.filter((i) => known.get(i.code) !== i.available);
    const queueIds: string[] = [];

    for (let at = 0; at < changed.length; at += CHUNK) {
      const chunk = changed.slice(at, at + CHUNK);
      const id = await this.outbound.enqueue({
        provider_id: providerId,
        branch_id: branchId,
        platform_order_id: null,
        external_order_id: null,
        action: full ? 'menu_push' : 'menu_availability',
        payload: {
          branch_id: branchId,
          items: chunk.map((c) => ({
            code: c.code,
            available: c.available,
            price: c.price,
            name: c.name,
          })),
        },
        dedupe_key: null,
        created_by: userId,
      });

      if (!id) continue;

      queueIds.push(id);

      for (const c of chunk) {
        await this.db('dlvp_menu_sync_state')
          .withSchema(S)
          .insert({
            provider_id: providerId,
            branch_id: branchId,
            provider_code: c.code,
            available: c.available,
            queue_id: id,
            pushed_at: new Date(),
          })
          .onConflict(['provider_id', 'branch_id', 'provider_code'])
          .merge(['available', 'queue_id', 'pushed_at']);
      }
    }

    return {
      provider_id: providerId,
      branch_id: branchId,
      mode: full ? 'full' : 'availability',
      items_total: items.length,
      items_queued: changed.length,
      queue_ids: queueIds,
    };
  }

  /* manual run: one branch, or every linked branch the user may see */
  async runFor(
    dto: RunMenuSyncDto,
    userId: string,
    scope: DataScope,
  ): Promise<MenuSyncResult[]> {
    const branchIds = dto.branch_id
      ? [dto.branch_id]
      : (
          await many<{ branch_id: string }>(
            this.db
              .from(`${S}.dlv_provider_branches`)
              .select('branch_id')
              .where({ provider_id: dto.provider_id, is_active: true })
              .whereNotNull('external_store_id'),
          )
        )
          .map((b) => b.branch_id)
          .filter((id) => scope.all_branches || scope.branch_ids.includes(id));
    const out: MenuSyncResult[] = [];

    for (const branchId of branchIds) {
      assertBranchInScope(scope, branchId);
      out.push(
        await this.sync(dto.provider_id, branchId, dto.full ?? false, userId),
      );
    }

    return out;
  }

  /* job: every provider with menu sync on, once per its own interval */
  async runDue(): Promise<number> {
    const configs = await many<ProviderConfigRow>(
      this.db
        .from(`${S}.dlvp_provider_configs`)
        .select('*')
        .where({ enabled: true, menu_sync_enabled: true }),
    );
    let queued = 0;

    for (const cfg of configs) {
      const last = this.lastRun.get(cfg.provider_id) ?? 0;

      if (Date.now() - last < cfg.menu_sync_interval_minutes * 60000) continue;

      this.lastRun.set(cfg.provider_id, Date.now());

      const branches = await many<{ branch_id: string }>(
        this.db
          .from(`${S}.dlv_provider_branches`)
          .select('branch_id')
          .where({ provider_id: cfg.provider_id, is_active: true })
          .whereNotNull('external_store_id'),
      );

      for (const b of branches) {
        const result = await this.sync(
          cfg.provider_id,
          b.branch_id,
          false,
          null,
        );

        queued += result.items_queued;
      }
    }

    return queued;
  }
}
