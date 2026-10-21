import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { tryHardDelete } from '../../../common/database/hard-delete';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { findBranches } from '../delivery.db';
import type { BranchRow } from '../delivery.db';
import {
  money,
  normalizeText,
  overlapPercent,
  shapeContains,
  validatePolygon,
} from '../delivery.helpers';
import type { Point, ZoneShape } from '../delivery.helpers';

import {
  CreateZoneDto,
  FeeTierDto,
  ListZonesQueryDto,
  ResolveZoneDto,
  UpdateZoneDto,
} from './dto/zone.dto';
import { ZonesRepository } from './zones.repository';
import type { FeeTier, ZoneResolution, ZoneRow, ZoneView } from './zones.types';

/* FR-DLV-001: more than 1% of the area shared = overlap */
const MAX_OVERLAP_PERCENT = 1;

function branchPoint(branch: BranchRow): Point | null {
  return branch.latitude !== null && branch.longitude !== null
    ? [Number(branch.longitude), Number(branch.latitude)]
    : null;
}

function shapeOf(zone: ZoneRow, branch: BranchRow): ZoneShape {
  return {
    zone_type: zone.zone_type,
    boundary: zone.boundary,
    radius_m: zone.radius_m,
    center: branchPoint(branch),
  };
}

function feeFor(zone: ZoneRow, amount: number | undefined): string | null {
  if (zone.fee_mode === 'fixed') return money(zone.base_fee);
  if (amount === undefined) return null;

  const tier = zone.fee_tiers.find(
    (row) => row.up_to === null || amount < row.up_to,
  );

  return money(tier?.fee ?? zone.base_fee);
}

/*
 * FR-DLV-001 — delivery zones per branch (decision 2026-10-21: the
 * three ways — polygon, radius from the branch, named areas).
 */
@Injectable()
export class ZonesService {
  constructor(private readonly repository: ZonesRepository) {}

  async list(query: ListZonesQueryDto, scope: DataScope): Promise<ZoneView[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const rows = await this.repository.list({
      branch_id: query.branch_id,
      is_active:
        query.is_active === undefined ? undefined : query.is_active === 'true',
      status: query.status ?? 'active',
      scope,
    });

    return this.views(rows);
  }

  async get(id: string, scope: DataScope): Promise<ZoneView> {
    const zone = await this.load(id);

    assertBranchInScope(scope, zone.branch_id);

    const [view] = await this.views([zone]);

    return view;
  }

  async create(
    dto: CreateZoneDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ZoneView> {
    assertBranchInScope(scope, dto.branch_id);

    const branch = await this.loadBranch(dto.branch_id);
    const data = this.zoneData(
      {
        zone_type: dto.zone_type,
        boundary: dto.boundary ?? null,
        radius_m: dto.radius_m ?? null,
        areas: dto.areas ?? [],
        fee_mode: dto.fee_mode ?? 'fixed',
        base_fee: dto.base_fee ?? 0,
        fee_tiers: dto.fee_tiers ?? [],
      },
      branch,
    );

    const id = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockBranch(trx, branch.id);

      const row = {
        ...data,
        branch_id: branch.id,
        name: dto.name.trim(),
        min_order_amount: money(dto.min_order_amount ?? 0),
        eta_minutes: dto.eta_minutes ?? null,
        priority: dto.priority ?? 0,
        is_active: dto.is_active ?? true,
        created_by: actorUserId,
      };

      if (row.is_active) await this.assertNoOverlap(trx, row, branch, null);

      return this.repository.insert(trx, row);
    });

    return this.get(id, scope);
  }

  async update(
    id: string,
    dto: UpdateZoneDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<ZoneView> {
    const zone = await this.load(id);

    assertBranchInScope(scope, zone.branch_id);

    if (zone.archived_at) {
      throw new UnprocessableEntityException({
        code: 'DLV_ZONE_ARCHIVED',
        message: 'The zone is archived.',
      });
    }

    const branch = await this.loadBranch(zone.branch_id);
    const shapeChanged =
      dto.zone_type !== undefined ||
      dto.boundary !== undefined ||
      dto.radius_m !== undefined ||
      dto.areas !== undefined ||
      dto.fee_mode !== undefined ||
      dto.base_fee !== undefined ||
      dto.fee_tiers !== undefined;
    const data: Record<string, unknown> = shapeChanged
      ? this.zoneData(
          {
            zone_type: dto.zone_type ?? zone.zone_type,
            boundary:
              dto.boundary ??
              (zone.boundary as unknown as Record<string, unknown> | null),
            radius_m: dto.radius_m ?? zone.radius_m,
            areas: dto.areas ?? zone.areas,
            fee_mode: dto.fee_mode ?? zone.fee_mode,
            base_fee: dto.base_fee ?? Number(zone.base_fee),
            fee_tiers: dto.fee_tiers ?? zone.fee_tiers,
          },
          branch,
        )
      : {};

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.min_order_amount !== undefined)
      data.min_order_amount = money(dto.min_order_amount);
    if (dto.eta_minutes !== undefined) data.eta_minutes = dto.eta_minutes;
    if (dto.priority !== undefined) data.priority = dto.priority;
    if (dto.is_active !== undefined) data.is_active = dto.is_active;

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockBranch(trx, branch.id);

      const merged = { ...zone, ...data };

      if (merged.is_active) {
        await this.assertNoOverlap(trx, merged, branch, zone.id);
      }

      await this.repository.update(trx, id, {
        ...data,
        updated_by: actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /*
   * Unused → deleted; used by orders (with the POS) → archived.
   */
  async remove(
    id: string,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DeleteOutcome> {
    const zone = await this.load(id);

    assertBranchInScope(scope, zone.branch_id);

    if (zone.archived_at) return { archived: true };

    return this.repository.knex.transaction(async (trx) => {
      if (await tryHardDelete(trx, 'dlv_zones', id)) {
        return { deleted: true as const };
      }

      await this.repository.update(trx, id, {
        archived_at: trx.fn.now(),
        is_active: false,
        updated_by: actorUserId,
      });

      return { archived: true as const };
    });
  }

  /*
   * The zone of an address: coordinates (polygon / radius zones) or an
   * area name (named areas). Highest priority wins.
   */
  async resolve(
    dto: ResolveZoneDto,
    scope: DataScope,
  ): Promise<ZoneResolution> {
    assertBranchInScope(scope, dto.branch_id);

    const branch = await this.loadBranch(dto.branch_id);

    if (!(branch.sales_channels ?? []).includes('delivery')) {
      throw new UnprocessableEntityException({
        code: 'CHANNEL_NOT_ENABLED',
        message: 'Delivery is not enabled for this branch.',
        channel: 'delivery',
      });
    }

    const hasPoint = dto.latitude !== undefined && dto.longitude !== undefined;
    const area = dto.area?.trim() ? normalizeText(dto.area) : null;

    if (!hasPoint && !area) {
      throw new UnprocessableEntityException({
        code: 'DLV_ADDRESS_REQUIRED',
        message: 'Send latitude and longitude, or an area name.',
      });
    }

    const zones = await this.repository.activeOfBranch(
      this.repository.knex,
      branch.id,
    );
    const point: Point | null = hasPoint
      ? [dto.longitude as number, dto.latitude as number]
      : null;
    const matches = zones.filter((zone) => {
      if (zone.zone_type === 'named_area') {
        return area !== null && zone.areas_normalized.includes(area);
      }

      return point !== null && shapeContains(shapeOf(zone, branch), point);
    });

    if (matches.length === 0) {
      throw new UnprocessableEntityException({
        code: 'DLV_ADDRESS_OUT_OF_ZONE',
        message: 'The address is outside the delivery zones of this branch.',
        branch_id: branch.id,
      });
    }

    const [zone, ...others] = matches;
    const fee = feeFor(zone, dto.order_amount);
    const missing =
      dto.order_amount === undefined
        ? null
        : new Decimal(zone.min_order_amount).minus(dto.order_amount);

    return {
      branch_id: branch.id,
      resolution: zone.zone_type === 'named_area' ? 'area' : 'coordinates',
      zone: {
        id: zone.id,
        name: zone.name,
        zone_type: zone.zone_type,
        priority: zone.priority,
      },
      currency_code: branch.currency_code,
      delivery_fee: fee,
      fee_mode: zone.fee_mode,
      fee_tiers: zone.fee_tiers,
      min_order_amount: money(zone.min_order_amount),
      eta_minutes: zone.eta_minutes,
      below_min_order: missing !== null && missing.greaterThan(0),
      amount_missing:
        missing !== null && missing.greaterThan(0) ? money(missing) : null,
      other_matches: others.map((row) => ({
        id: row.id,
        name: row.name,
        priority: row.priority,
      })),
    };
  }

  /* ------------------------------ helpers --------------------------- */

  /*
   * Shape and fee fields, checked for the zone type.
   */
  private zoneData(
    input: {
      zone_type: ZoneRow['zone_type'];
      boundary: Record<string, unknown> | null;
      radius_m: number | null;
      areas: string[];
      fee_mode: 'fixed' | 'tiered';
      base_fee: number;
      fee_tiers: (FeeTierDto | FeeTier)[];
    },
    branch: BranchRow,
  ): Record<string, unknown> {
    const data: Record<string, unknown> = {
      zone_type: input.zone_type,
      boundary: null,
      radius_m: null,
      areas: [],
      areas_normalized: [],
    };

    if (input.zone_type === 'polygon') {
      data.boundary = JSON.stringify(validatePolygon(input.boundary));
    } else if (input.zone_type === 'radius') {
      if (!input.radius_m) {
        throw new UnprocessableEntityException({
          code: 'DLV_RADIUS_REQUIRED',
          message: 'A radius zone needs radius_m.',
        });
      }

      if (!branchPoint(branch)) {
        throw new UnprocessableEntityException({
          code: 'DLV_BRANCH_LOCATION_REQUIRED',
          message:
            'Set the branch latitude and longitude first (radius zones start from the branch).',
          branch_id: branch.id,
        });
      }

      data.radius_m = input.radius_m;
    } else {
      const areas = [
        ...new Set(input.areas.map((name) => name.trim()).filter(Boolean)),
      ];

      if (areas.length === 0) {
        throw new UnprocessableEntityException({
          code: 'DLV_AREAS_REQUIRED',
          message: 'A named-area zone needs at least one area name.',
        });
      }

      data.areas = areas;
      data.areas_normalized = [...new Set(areas.map(normalizeText))];
    }

    data.fee_mode = input.fee_mode;
    data.base_fee = money(input.base_fee);
    data.fee_tiers = JSON.stringify(
      input.fee_mode === 'tiered' ? this.checkTiers(input.fee_tiers) : [],
    );

    return data;
  }

  private checkTiers(tiers: (FeeTierDto | FeeTier)[]): FeeTier[] {
    const fail = (message: string): never => {
      throw new UnprocessableEntityException({
        code: 'DLV_INVALID_FEE_TIERS',
        message,
      });
    };

    if (tiers.length === 0) fail('A tiered fee needs at least one tier.');

    let previous = 0;

    tiers.forEach((tier, index) => {
      const last = index === tiers.length - 1;

      if (last && tier.up_to !== null) fail('The last tier has up_to null.');
      if (!last && tier.up_to === null)
        fail('Only the last tier has up_to null.');
      if (tier.up_to !== null) {
        if (tier.up_to <= previous) fail('up_to must go up from tier to tier.');
        previous = tier.up_to;
      }
    });

    return tiers.map((tier) => ({
      up_to: tier.up_to,
      fee: Number(money(tier.fee)),
    }));
  }

  private async assertNoOverlap(
    trx: Knex.Transaction,
    zone: Record<string, unknown> | ZoneRow,
    branch: BranchRow,
    selfId: string | null,
  ): Promise<void> {
    const candidate = zone as ZoneRow;
    const others = (
      await this.repository.activeOfBranch(trx, branch.id)
    ).filter((row) => row.id !== selfId);

    if (candidate.zone_type === 'named_area') {
      const mine = new Set(
        Array.isArray(candidate.areas_normalized)
          ? candidate.areas_normalized
          : [],
      );

      for (const other of others.filter(
        (row) => row.zone_type === 'named_area',
      )) {
        const shared = other.areas_normalized.filter((name) => mine.has(name));

        if (shared.length > 0) {
          throw new UnprocessableEntityException({
            code: 'DLV_ZONE_OVERLAP',
            message:
              'Some areas are already in another active zone of this branch.',
            zone_id: other.id,
            zone_name: other.name,
            areas: other.areas.filter((name) => mine.has(normalizeText(name))),
          });
        }
      }

      return;
    }

    const boundary =
      typeof candidate.boundary === 'string'
        ? (JSON.parse(candidate.boundary) as ZoneRow['boundary'])
        : candidate.boundary;
    const shape = shapeOf({ ...candidate, boundary }, branch);

    for (const other of others.filter(
      (row) => row.zone_type !== 'named_area',
    )) {
      const otherShape = shapeOf(other, branch);
      const percent = Math.max(
        overlapPercent(shape, otherShape),
        overlapPercent(otherShape, shape),
      );

      if (percent > MAX_OVERLAP_PERCENT) {
        throw new UnprocessableEntityException({
          code: 'DLV_ZONE_OVERLAP',
          message: 'The zone overlaps another active zone of this branch.',
          zone_id: other.id,
          zone_name: other.name,
          overlap_percent: Number(percent.toFixed(2)),
        });
      }
    }
  }

  private async views(rows: ZoneRow[]): Promise<ZoneView[]> {
    const branches = await findBranches(this.repository.knex, [
      ...new Set(rows.map((row) => row.branch_id)),
    ]);

    return rows.map((row) => {
      const branch = branches.find((b) => b.id === row.branch_id);
      const point = branch ? branchPoint(branch) : null;
      const { areas_normalized: _normalized, ...rest } = row;

      void _normalized;

      return {
        ...rest,
        branch_name: branch?.name ?? '',
        currency_code: branch?.currency_code ?? '',
        center:
          row.zone_type === 'radius' && point
            ? { latitude: point[1], longitude: point[0] }
            : null,
      };
    });
  }

  private async loadBranch(id: string): Promise<BranchRow> {
    const [branch] = await findBranches(this.repository.knex, [id]);

    if (!branch || branch.archived_at) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return branch;
  }

  private async load(id: string): Promise<ZoneRow> {
    const zone = await this.repository.findById(this.repository.knex, id);

    if (!zone) {
      throw new NotFoundException({
        code: 'DLV_ZONE_NOT_FOUND',
        message: 'Delivery zone was not found.',
      });
    }

    return zone;
  }
}
