import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { APP } from '../payments.constants';

import type {
  CreateScaleDto,
  ItemWeighConfigDto,
  ListItemConfigQueryDto,
  ListScalesQueryDto,
  TareDto,
  UpdateScaleDto,
} from './dto/scl.dto';
import { compileCustomPattern } from './parsers/scale-parsers';
import type {
  CommandRow,
  ItemWeighRow,
  ReadingRow,
  ScaleRow,
} from './scl.types';

const ONLINE_WINDOW_MS = 60_000;

export type ScaleView = Omit<ScaleRow, 'token_hash'> & {
  online: boolean;
  has_bridge_token: boolean;
};

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

@Injectable()
export class SclScalesService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private view(row: ScaleRow): ScaleView {
    const { token_hash: hash, ...rest } = row;

    return {
      ...rest,
      online:
        row.last_seen_at !== null &&
        Date.now() - row.last_seen_at.getTime() < ONLINE_WINDOW_MS,
      has_bridge_token: hash !== null,
    };
  }

  async getRow(id: string): Promise<ScaleRow> {
    const row = await this.db()('scl_scales')
      .withSchema(APP)
      .where({ id })
      .select<ScaleRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'SCL_SCALE_NOT_FOUND',
        message: 'Scale was not found.',
      });
    }

    return row;
  }

  async list(
    query: ListScalesQueryDto,
    scope: DataScope,
  ): Promise<{ items: ScaleView[] }> {
    const q = this.db()('scl_scales').withSchema(APP);

    applyBranchScope(q, 'branch_id', scope);

    if (query.branch_id) void q.where({ branch_id: query.branch_id });
    if (query.terminal_id) void q.where({ terminal_id: query.terminal_id });

    const rows = await q.orderBy('code').select<ScaleRow[]>('*');

    return { items: rows.map((r) => this.view(r)) };
  }

  async get(id: string, scope: DataScope) {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);

    const last = await this.db()('scl_readings')
      .withSchema(APP)
      .where({ scale_id: id })
      .orderBy('recorded_at', 'desc')
      .select<ReadingRow[]>('*')
      .first();

    return { ...this.view(row), last_reading: last ?? null };
  }

  private checkProtocolConfig(
    protocol: string,
    config: Record<string, unknown>,
  ): void {
    if (protocol === 'custom_regex' && !compileCustomPattern(config.pattern)) {
      throw new UnprocessableEntityException({
        code: 'SCL_PATTERN_INVALID',
        message:
          'protocol_config.pattern must be a valid, simple regular expression (max 200 chars) with a named group "weight".',
      });
    }
  }

  private async checkRefs(
    branchId: string,
    terminalId?: string | null,
    deviceId?: string | null,
  ): Promise<void> {
    if (terminalId) {
      const t = await this.db()('pos_terminals')
        .withSchema(APP)
        .where({ id: terminalId, branch_id: branchId })
        .select<{ id: string }[]>('id')
        .first();

      if (!t) {
        throw new UnprocessableEntityException({
          code: 'SCL_TERMINAL_INVALID',
          message: 'The terminal does not exist in this branch.',
        });
      }
    }

    if (deviceId) {
      const d = await this.db()('dev_devices')
        .withSchema(APP)
        .where({ id: deviceId, branch_id: branchId, device_type: 'scale' })
        .select<{ id: string }[]>('id')
        .first();

      if (!d) {
        throw new UnprocessableEntityException({
          code: 'SCL_DEVICE_INVALID',
          message: 'The device is not a scale of this branch.',
        });
      }
    }
  }

  /* the bridge token is returned ONCE here and on rotate */
  async create(dto: CreateScaleDto, userId: string, scope: DataScope) {
    assertBranchInScope(scope, dto.branch_id);
    this.checkProtocolConfig(
      dto.protocol ?? 'generic_ascii',
      dto.protocol_config ?? {},
    );
    await this.checkRefs(dto.branch_id, dto.terminal_id, dto.device_id);

    const dup = await this.db()('scl_scales')
      .withSchema(APP)
      .where({ branch_id: dto.branch_id })
      .whereRaw('lower(code) = ?', [dto.code.toLowerCase()])
      .select<{ id: string }[]>('id')
      .first();

    if (dup) {
      throw new ConflictException({
        code: 'SCL_CODE_EXISTS',
        message: 'A scale with this code already exists in the branch.',
      });
    }

    const token = randomBytes(32).toString('base64url');
    const [row] = await this.db()('scl_scales')
      .withSchema(APP)
      .insert({
        branch_id: dto.branch_id,
        terminal_id: dto.terminal_id ?? null,
        device_id: dto.device_id ?? null,
        code: dto.code,
        name: dto.name,
        protocol: dto.protocol ?? 'generic_ascii',
        protocol_config: JSON.stringify(dto.protocol_config ?? {}),
        unit: dto.unit ?? 'kg',
        decimals: dto.decimals ?? 3,
        capacity: dto.capacity ?? null,
        stable_required: dto.stable_required ?? true,
        max_age_seconds: dto.max_age_seconds ?? 10,
        token_hash: sha256(token),
        token_rotated_at: new Date(),
        created_by: userId,
      })
      .returning<ScaleRow[]>('*');

    return { ...this.view(row), bridge_token: token };
  }

  async update(
    id: string,
    dto: UpdateScaleDto,
    scope: DataScope,
  ): Promise<ScaleView> {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);

    const protocol = dto.protocol ?? row.protocol;
    const config = dto.protocol_config ?? row.protocol_config;

    if (dto.protocol !== undefined || dto.protocol_config !== undefined) {
      this.checkProtocolConfig(protocol, config);
    }

    await this.checkRefs(row.branch_id, dto.terminal_id, dto.device_id);

    const patch: Record<string, unknown> = {};

    if (dto.terminal_id !== undefined) patch.terminal_id = dto.terminal_id;
    if (dto.device_id !== undefined) patch.device_id = dto.device_id;
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.protocol !== undefined) patch.protocol = dto.protocol;
    if (dto.protocol_config !== undefined)
      patch.protocol_config = JSON.stringify(dto.protocol_config);
    if (dto.unit !== undefined) patch.unit = dto.unit;
    if (dto.decimals !== undefined) patch.decimals = dto.decimals;
    if (dto.capacity !== undefined) patch.capacity = dto.capacity;
    if (dto.stable_required !== undefined)
      patch.stable_required = dto.stable_required;
    if (dto.max_age_seconds !== undefined)
      patch.max_age_seconds = dto.max_age_seconds;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    if (Object.keys(patch).length > 0) {
      await this.db()('scl_scales')
        .withSchema(APP)
        .where({ id })
        .update({ ...patch, updated_at: new Date() });
    }

    return this.view(await this.getRow(id));
  }

  async rotateToken(id: string, scope: DataScope) {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);

    const token = randomBytes(32).toString('base64url');

    await this.db()('scl_scales')
      .withSchema(APP)
      .where({ id })
      .update({
        token_hash: sha256(token),
        token_rotated_at: new Date(),
        updated_at: new Date(),
      });

    return { id, bridge_token: token };
  }

  async remove(id: string, scope: DataScope): Promise<void> {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);

    const used = await this.db()('scl_readings')
      .withSchema(APP)
      .where({ scale_id: id })
      .whereNotNull('consumed_at')
      .select<{ id: string }[]>('id')
      .first();

    if (used) {
      throw new ConflictException({
        code: 'SCL_SCALE_IN_USE',
        message:
          'Readings of this scale were used by sales or receipts; deactivate it instead.',
      });
    }

    await this.db()('scl_scales').withSchema(APP).where({ id }).del();
  }

  /* ---------------- tare / zero ---------------- */

  async tare(id: string, dto: TareDto, userId: string, scope: DataScope) {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);

    if (dto.mode === 'preset') {
      if (dto.value === undefined) {
        throw new UnprocessableEntityException({
          code: 'SCL_TARE_VALUE_REQUIRED',
          message: 'Give the container weight (value) for a preset tare.',
        });
      }

      await this.db()('scl_scales')
        .withSchema(APP)
        .where({ id })
        .update({
          tare_preset: new Decimal(dto.value).toFixed(4),
          updated_at: new Date(),
        });

      return {
        mode: 'preset',
        tare_preset: new Decimal(dto.value).toFixed(4),
        unit: row.unit,
      };
    }

    const command = await this.queueCommand(id, 'tare', userId);

    return { mode: 'device', command };
  }

  async clearTare(id: string, scope: DataScope) {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);
    await this.db()('scl_scales')
      .withSchema(APP)
      .where({ id })
      .update({ tare_preset: '0', updated_at: new Date() });

    return { tare_preset: '0.0000', unit: row.unit };
  }

  async zero(id: string, userId: string, scope: DataScope) {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);

    return { command: await this.queueCommand(id, 'zero', userId) };
  }

  private async queueCommand(
    scaleId: string,
    command: 'tare' | 'zero',
    userId: string,
  ): Promise<CommandRow> {
    const [row] = await this.db()('scl_commands')
      .withSchema(APP)
      .insert({ scale_id: scaleId, command, created_by: userId })
      .returning<CommandRow[]>('*');

    return row;
  }

  /* ---------------- bridge agent (token auth, no JWT) ---------------- */

  async authenticateBridge(
    scaleId: string,
    token: string | undefined,
  ): Promise<ScaleRow> {
    const row = await this.db()('scl_scales')
      .withSchema(APP)
      .where({ id: scaleId })
      .select<ScaleRow[]>('*')
      .first();
    const given = Buffer.from(sha256(token ?? ''));
    const expected = Buffer.from(
      row?.token_hash ?? sha256(randomBytes(8).toString('hex')),
    );
    const ok =
      given.length === expected.length && timingSafeEqual(given, expected);

    if (!row || !row.token_hash || !token || !ok) {
      throw new UnauthorizedException({
        code: 'SCL_BRIDGE_TOKEN_INVALID',
        message: 'The scale token is missing or wrong.',
      });
    }

    if (!row.is_active) {
      throw new ForbiddenException({
        code: 'SCL_SCALE_INACTIVE',
        message: 'The scale is deactivated.',
      });
    }

    return row;
  }

  /* hands the pending commands to the bridge once (marks them sent) */
  takePendingCommands(scaleId: string): Promise<CommandRow[]> {
    return this.db()('scl_commands')
      .withSchema(APP)
      .where({ scale_id: scaleId, status: 'pending' })
      .update({ status: 'sent', updated_at: new Date() })
      .returning<CommandRow[]>('*');
  }

  async ackCommand(
    scaleId: string,
    commandId: string,
    ok: boolean,
    result: string | undefined,
  ): Promise<CommandRow> {
    const [row] = await this.db()('scl_commands')
      .withSchema(APP)
      .where({ id: commandId, scale_id: scaleId })
      .whereIn('status', ['pending', 'sent'])
      .update({
        status: ok ? 'done' : 'failed',
        result: result ?? null,
        updated_at: new Date(),
      })
      .returning<CommandRow[]>('*');

    if (!row) {
      throw new NotFoundException({
        code: 'SCL_COMMAND_NOT_FOUND',
        message: 'No open command with this id.',
      });
    }

    return row;
  }

  /* ---------------- weighed items ---------------- */

  async listItemConfig(
    query: ListItemConfigQueryDto,
  ): Promise<{ items: ItemWeighRow[] }> {
    const q = this.db()('scl_item_weigh_config').withSchema(APP);

    if (query.scope) void q.where({ scope: query.scope });
    if (query.item_id) void q.where({ item_id: query.item_id });

    return { items: await q.orderBy('created_at').select<ItemWeighRow[]>('*') };
  }

  async upsertItemConfig(
    dto: ItemWeighConfigDto,
    userId: string,
  ): Promise<ItemWeighRow> {
    const table = dto.scope === 'menu' ? 'mnu_items' : 'inv_items';
    const item = await this.db()(table)
      .withSchema(APP)
      .where({ id: dto.item_id })
      .select<{ id: string }[]>('id')
      .first();

    if (!item) {
      throw new NotFoundException({
        code: 'SCL_ITEM_NOT_FOUND',
        message: 'The item does not exist.',
      });
    }

    const values = {
      weigh_unit: dto.weigh_unit ?? 'kg',
      require_scale: dto.require_scale ?? true,
      tare_default: dto.tare_default ?? '0',
      tolerance_pct: dto.tolerance_pct ?? '2.00',
    };
    const [row] = await this.db()('scl_item_weigh_config')
      .withSchema(APP)
      .insert({
        scope: dto.scope,
        item_id: dto.item_id,
        created_by: userId,
        ...values,
      })
      .onConflict(['scope', 'item_id'])
      .merge({ ...values, updated_at: new Date() })
      .returning<ItemWeighRow[]>('*');

    return row;
  }

  async removeItemConfig(id: string): Promise<void> {
    const count = await this.db()('scl_item_weigh_config')
      .withSchema(APP)
      .where({ id })
      .del();

    if (count === 0) {
      throw new NotFoundException({
        code: 'SCL_ITEM_CONFIG_NOT_FOUND',
        message: 'Weighed-item setting was not found.',
      });
    }
  }
}
