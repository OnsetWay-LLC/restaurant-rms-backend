import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { APP, errorMessage } from '../payments.constants';

import type {
  BridgeReadingDto,
  GoodsReceiptCheckDto,
  ManualReadingDto,
  PostReadingsDto,
  WeighQueryDto,
} from './dto/scl.dto';
import {
  convertWeight,
  parseScaleInput,
  toUnit,
} from './parsers/scale-parsers';
import { SclScalesService } from './scl-scales.service';
import type {
  ItemWeighRow,
  ParsedReading,
  ReadingRow,
  ScaleRow,
  WeightUnit,
} from './scl.types';

const DAY_MS = 24 * 60 * 60 * 1000;
const UNCONSUMED_KEEP_DAYS = 3;
const CONSUMED_KEEP_DAYS = 400;
const DEFAULT_TOLERANCE = '2.00';

export interface WeighResult {
  reading_id: string;
  scale_id: string;
  unit: WeightUnit;
  net: string;
  gross: string;
  tare: string;
  original_unit: WeightUnit;
  stable: boolean;
  source: 'bridge' | 'manual';
  recorded_at: Date;
  age_seconds: number;
}

export interface IngestResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; reason: string }[];
  /* commands for the bridge to run (tare / zero) */
  commands: { id: string; command: string }[];
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * Scale readings: the bridge agent (a small program next to the scale)
 * pushes them; POS asks for the current stable weight and then "consumes"
 * the reading so one weighing can never be used twice.
 */
@Injectable()
export class SclReadingsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(SclReadingsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly scales: SclScalesService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.purge();
    }, DAY_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async purge(): Promise<{ unconsumed: number; consumed: number }> {
    try {
      const unconsumed = await this.db()('scl_readings')
        .withSchema(APP)
        .whereNull('consumed_at')
        .where(
          'received_at',
          '<',
          new Date(Date.now() - UNCONSUMED_KEEP_DAYS * DAY_MS),
        )
        .del();
      const consumed = await this.db()('scl_readings')
        .withSchema(APP)
        .whereNotNull('consumed_at')
        .where(
          'received_at',
          '<',
          new Date(Date.now() - CONSUMED_KEEP_DAYS * DAY_MS),
        )
        .del();

      return { unconsumed, consumed };
    } catch (error) {
      this.logger.warn(`scale reading purge failed: ${errorMessage(error)}`);

      return { unconsumed: 0, consumed: 0 };
    }
  }

  /* ---------------- ingest (bridge) ---------------- */

  private fromDto(
    scale: ScaleRow,
    dto: BridgeReadingDto,
  ): ParsedReading | null {
    if (dto.raw !== undefined || dto.raw_b64 !== undefined) {
      return parseScaleInput(
        scale.protocol,
        { raw: dto.raw, raw_b64: dto.raw_b64 },
        scale.protocol_config,
        scale.protocol === 'toledo_8217' ? scale.unit : null,
      );
    }

    if (dto.weight === undefined) return null;

    return {
      weight: dto.weight,
      unit: dto.unit ?? null,
      stable: dto.stable ?? true,
      overload: dto.overload ?? false,
      tare: dto.tare ?? null,
      net_only: false,
    };
  }

  async ingest(scale: ScaleRow, dto: PostReadingsDto): Promise<IngestResult> {
    const rejected: { index: number; reason: string }[] = [];
    const prepared: Record<string, unknown>[] = [];
    const clientIds = dto.readings
      .map((r) => r.client_generated_id)
      .filter((v): v is string => Boolean(v));
    const known = new Set<string>();

    if (clientIds.length > 0) {
      const rows = await this.db()('scl_readings')
        .withSchema(APP)
        .where({ scale_id: scale.id })
        .whereIn('client_generated_id', clientIds)
        .select<{ client_generated_id: string }[]>('client_generated_id');

      for (const r of rows) known.add(r.client_generated_id);
    }

    let duplicates = 0;
    let newest: Date | null = null;
    const seenInBatch = new Set<string>();

    for (const [index, item] of dto.readings.entries()) {
      const cgid = item.client_generated_id;

      if (cgid && (known.has(cgid) || seenInBatch.has(cgid))) {
        duplicates += 1;
        continue;
      }

      const parsed = this.fromDto(scale, item);

      if (!parsed) {
        rejected.push({ index, reason: 'unparsed' });
        continue;
      }

      const unit = parsed.unit ?? scale.unit;
      const weight = new Decimal(parsed.weight);
      const presetInUnit = convertWeight(scale.tare_preset, scale.unit, unit);
      const deviceTare = new Decimal(parsed.tare ?? 0);
      let gross = weight;
      let tare = deviceTare.plus(presetInUnit);

      if (parsed.net_only) {
        /* the indicator already deducted its own tare: weight is net */
        gross = weight.plus(deviceTare);
        tare = deviceTare.plus(presetInUnit);
      }

      const net = gross.minus(tare);
      const now = Date.now();
      const asked = item.recorded_at
        ? new Date(item.recorded_at).getTime()
        : now;
      const recordedAt = new Date(
        Number.isFinite(asked) && asked <= now + 60_000 ? asked : now,
      );

      if (cgid) seenInBatch.add(cgid);

      if (!newest || recordedAt > newest) newest = recordedAt;

      prepared.push({
        scale_id: scale.id,
        branch_id: scale.branch_id,
        gross: gross.toFixed(4),
        tare: tare.toFixed(4),
        net: net.toFixed(4),
        unit,
        stable: parsed.stable && !parsed.overload,
        overload: parsed.overload,
        source: 'bridge',
        raw:
          (item.raw ?? (item.raw_b64 ? `b64:${item.raw_b64}` : null))?.slice(
            0,
            300,
          ) ?? null,
        client_generated_id: cgid ?? null,
        recorded_at: recordedAt,
      });
    }

    if (prepared.length > 0) {
      try {
        await this.db()('scl_readings').withSchema(APP).insert(prepared);
      } catch (error) {
        /* a retry raced us on the same client_generated_id: treat the whole batch as already received */
        if (!isUniqueViolation(error)) throw error;

        duplicates += prepared.length;
        prepared.length = 0;
      }
    }

    await this.db()('scl_scales')
      .withSchema(APP)
      .where({ id: scale.id })
      .update({
        last_seen_at: new Date(),
        ...(newest ? { last_reading_at: newest } : {}),
      });

    const commands = await this.scales.takePendingCommands(scale.id);

    return {
      accepted: prepared.length,
      duplicates,
      rejected,
      commands: commands.map((c) => ({ id: c.id, command: c.command })),
    };
  }

  async manual(
    scaleId: string,
    dto: ManualReadingDto,
    userId: string,
    scope: DataScope,
  ): Promise<ReadingRow> {
    const scale = await this.scales.getRow(scaleId);

    assertBranchInScope(scope, scale.branch_id);

    const unit = dto.unit ?? scale.unit;
    const gross = new Decimal(dto.weight);
    const tare = new Decimal(dto.tare ?? 0);

    if (tare.gte(gross)) {
      throw new UnprocessableEntityException({
        code: 'SCL_WEIGHT_NOT_POSITIVE',
        message: 'The tare is not less than the weight.',
      });
    }

    const [row] = await this.db()('scl_readings')
      .withSchema(APP)
      .insert({
        scale_id: scale.id,
        branch_id: scale.branch_id,
        gross: gross.toFixed(4),
        tare: tare.toFixed(4),
        net: gross.minus(tare).toFixed(4),
        unit,
        stable: true,
        overload: false,
        source: 'manual',
        raw: `manual: ${dto.reason}`.slice(0, 300),
        recorded_at: new Date(),
        created_by: userId,
      })
      .returning<ReadingRow[]>('*');

    return row;
  }

  /* ---------------- read ---------------- */

  async history(
    scaleId: string,
    limit: number,
    scope: DataScope,
  ): Promise<{ items: ReadingRow[] }> {
    const scale = await this.scales.getRow(scaleId);

    assertBranchInScope(scope, scale.branch_id);

    const items = await this.db()('scl_readings')
      .withSchema(APP)
      .where({ scale_id: scaleId })
      .orderBy('recorded_at', 'desc')
      .limit(limit)
      .select<ReadingRow[]>('*');

    return { items };
  }

  /*
   * The weight POS may use right now: the LATEST reading must be stable,
   * fresh, positive and not used yet - otherwise a precise 409 / 422 says why.
   */
  async weigh(
    scaleId: string,
    query: WeighQueryDto,
    scope: DataScope,
  ): Promise<WeighResult> {
    const scale = await this.scales.getRow(scaleId);

    assertBranchInScope(scope, scale.branch_id);

    if (!scale.is_active) {
      throw new ConflictException({
        code: 'SCL_SCALE_INACTIVE',
        message: 'The scale is deactivated.',
      });
    }

    const latest = await this.db()('scl_readings')
      .withSchema(APP)
      .where({ scale_id: scaleId })
      .orderBy('recorded_at', 'desc')
      .select<ReadingRow[]>('*')
      .first();

    if (!latest) {
      throw new ConflictException({
        code: 'SCL_NO_READING',
        message: 'The scale has not sent any weight yet.',
      });
    }

    const maxAge = query.max_age_seconds ?? scale.max_age_seconds;
    const age = Math.max(
      0,
      Math.round((Date.now() - latest.recorded_at.getTime()) / 1000),
    );

    if (latest.consumed_at) {
      throw new ConflictException({
        code: 'SCL_READING_ALREADY_USED',
        message: 'This weight was already used; place the next item.',
      });
    }

    if (age > maxAge) {
      throw new ConflictException({
        code: 'SCL_READING_STALE',
        message: `The last weight is ${age}s old (limit ${maxAge}s); check the scale connection.`,
        age_seconds: age,
      });
    }

    if (latest.overload) {
      throw new UnprocessableEntityException({
        code: 'SCL_OVERLOAD',
        message: 'The scale is overloaded.',
      });
    }

    if (scale.stable_required && !latest.stable) {
      throw new ConflictException({
        code: 'SCL_WEIGHT_UNSTABLE',
        message: 'The weight is still moving.',
      });
    }

    if (new Decimal(latest.net).lte(0)) {
      throw new UnprocessableEntityException({
        code: 'SCL_WEIGHT_NOT_POSITIVE',
        message: 'Nothing is on the scale (net weight is zero or negative).',
      });
    }

    const unit = query.unit ?? latest.unit;

    return {
      reading_id: latest.id,
      scale_id: scale.id,
      unit,
      net: convertWeight(latest.net, latest.unit, unit).toFixed(4),
      gross: convertWeight(latest.gross, latest.unit, unit).toFixed(4),
      tare: convertWeight(latest.tare, latest.unit, unit).toFixed(4),
      original_unit: latest.unit,
      stable: latest.stable,
      source: latest.source,
      recorded_at: latest.recorded_at,
      age_seconds: age,
    };
  }

  /*
   * Marks a reading as used (one weighing = one use). Exported for POS and
   * goods receipt: pass their transaction so it commits with the line.
   */
  async consume(
    readingId: string,
    purpose: 'pos_line' | 'goods_receipt' | 'other',
    refId: string | null,
    userId: string,
    scope: DataScope | null,
    db: Knex | Knex.Transaction = this.db(),
  ): Promise<ReadingRow> {
    const existing = await db('scl_readings')
      .withSchema(APP)
      .where({ id: readingId })
      .select<ReadingRow[]>('*')
      .first();

    if (!existing) {
      throw new NotFoundException({
        code: 'SCL_READING_NOT_FOUND',
        message: 'Reading was not found.',
      });
    }

    if (scope) assertBranchInScope(scope, existing.branch_id);

    const [row] = await db('scl_readings')
      .withSchema(APP)
      .where({ id: readingId })
      .whereNull('consumed_at')
      .update({
        consumed_at: new Date(),
        consumed_purpose: purpose,
        consumed_ref: refId,
        consumed_by: userId,
      })
      .returning<ReadingRow[]>('*');

    if (!row) {
      throw new ConflictException({
        code: 'SCL_READING_ALREADY_USED',
        message: 'This weight was already used.',
      });
    }

    return row;
  }

  /*
   * Server-side weighing rule for a document line (POS by-weight item, goods
   * receipt). Item config (scale N1_PAY `scl_item_weigh_config`):
   *  - not configured and no reading: nothing to do (returns null);
   *  - configured with require_scale and no reading: 422 SCL_SCALE_REQUIRED;
   *  - reading given: must be of the same branch, unused, stable (when the
   *    scale demands it), fresh, not overloaded, positive, and the line
   *    quantity must equal the weighed net (in the item's weigh unit) within
   *    the item tolerance. Returns the reading; the caller then calls
   *    consume() in the SAME transaction after the line row exists.
   */
  async checkLineWeight(
    db: Knex | Knex.Transaction,
    args: {
      scope: 'menu' | 'inventory';
      itemId: string;
      quantity: string | number;
      readingId: string | null;
      branchId: string;
      /* unit the quantity is expressed in (default: the item's weigh unit) */
      quantityUnit?: WeightUnit;
      /* a document being re-saved may reuse the readings it already consumed */
      sameDoc?: { purpose: 'pos_line' | 'goods_receipt'; refId: string };
    },
  ): Promise<ReadingRow | null> {
    const config = await db('scl_item_weigh_config')
      .withSchema(APP)
      .where({ scope: args.scope, item_id: args.itemId })
      .select<ItemWeighRow[]>('*')
      .first();

    if (!args.readingId) {
      if (config?.require_scale) {
        throw new UnprocessableEntityException({
          code: 'SCL_SCALE_REQUIRED',
          message:
            'This item must be weighed on the scale; send the scale reading.',
        });
      }

      return null;
    }

    if (!config) {
      throw new UnprocessableEntityException({
        code: 'SCL_ITEM_NOT_WEIGHED',
        message:
          'This item is not set up for weighing; remove the scale reading.',
      });
    }

    const reading = await db('scl_readings')
      .withSchema(APP)
      .where({ id: args.readingId })
      .select<ReadingRow[]>('*')
      .first();

    if (!reading) {
      throw new NotFoundException({
        code: 'SCL_READING_NOT_FOUND',
        message: 'Reading was not found.',
      });
    }

    if (reading.branch_id !== args.branchId) {
      throw new UnprocessableEntityException({
        code: 'SCL_READING_BRANCH_MISMATCH',
        message: 'The scale reading belongs to another branch.',
      });
    }

    const reused =
      reading.consumed_at !== null &&
      args.sameDoc !== undefined &&
      reading.consumed_purpose === args.sameDoc.purpose &&
      reading.consumed_ref === args.sameDoc.refId;

    if (reading.consumed_at && !reused) {
      throw new ConflictException({
        code: 'SCL_READING_ALREADY_USED',
        message: 'This weight was already used.',
      });
    }

    const scale = await this.scales.getRow(reading.scale_id);
    const age = Math.max(
      0,
      Math.round((Date.now() - reading.recorded_at.getTime()) / 1000),
    );

    if (!reused && reading.source === 'bridge' && age > scale.max_age_seconds) {
      throw new ConflictException({
        code: 'SCL_READING_STALE',
        message: `The weight is ${age}s old (limit ${scale.max_age_seconds}s); weigh again.`,
        age_seconds: age,
      });
    }

    if (reading.overload) {
      throw new UnprocessableEntityException({
        code: 'SCL_OVERLOAD',
        message: 'The scale is overloaded.',
      });
    }

    if (scale.stable_required && !reading.stable) {
      throw new ConflictException({
        code: 'SCL_WEIGHT_UNSTABLE',
        message: 'The weight was not stable.',
      });
    }

    if (new Decimal(reading.net).lte(0)) {
      throw new UnprocessableEntityException({
        code: 'SCL_WEIGHT_NOT_POSITIVE',
        message: 'Nothing was on the scale (net weight is zero or negative).',
      });
    }

    const weighed = convertWeight(reading.net, reading.unit, config.weigh_unit);
    const wanted = convertWeight(
      args.quantity,
      args.quantityUnit ?? config.weigh_unit,
      config.weigh_unit,
    );
    const allowed = Decimal.max(
      weighed.times(config.tolerance_pct).div(100),
      '0.001',
    );

    if (wanted.minus(weighed).abs().gt(allowed)) {
      throw new UnprocessableEntityException({
        code: 'SCL_QUANTITY_MISMATCH',
        message: 'The line quantity differs from the weighed quantity.',
        weighed_qty: weighed.toFixed(4),
        unit: config.weigh_unit,
        tolerance_pct: config.tolerance_pct,
      });
    }

    return reading;
  }

  /*
   * Goods receipt lines (called by purchasing inside its transaction after
   * the lines are saved). A line may carry `scale_reading_id`; the weighed
   * net must match accepted + rejected quantity within the item tolerance
   * (scope inventory). The UOM of the line must be a weight unit (kg, g, lb,
   * oz) for a weighed line. The reading is consumed against the receipt id;
   * re-saving the same draft with the same reading is allowed.
   */
  async applyToReceipt(
    trx: Knex.Transaction,
    args: {
      receiptId: string;
      branchId: string;
      userId: string;
      lines: {
        line_no: number;
        item_id: string;
        uom_id: string;
        quantity: string;
        scale_reading_id: string | null;
      }[];
    },
  ): Promise<void> {
    for (const line of args.lines) {
      let unit: WeightUnit | undefined;

      if (line.scale_reading_id) {
        const uom = await trx('uom_units')
          .withSchema(APP)
          .where({ id: line.uom_id })
          .select<{ code: string }[]>('code')
          .first();

        unit = toUnit(uom?.code.toLowerCase()) ?? undefined;

        if (!unit) {
          throw new UnprocessableEntityException({
            code: 'SCL_UOM_NOT_WEIGHT',
            message: 'A weighed line must use a weight unit (kg, g, lb, oz).',
            line_no: line.line_no,
          });
        }
      }

      let reading: ReadingRow | null;

      try {
        reading = await this.checkLineWeight(trx, {
          scope: 'inventory',
          itemId: line.item_id,
          quantity: line.quantity,
          readingId: line.scale_reading_id,
          branchId: args.branchId,
          quantityUnit: unit,
          sameDoc: { purpose: 'goods_receipt', refId: args.receiptId },
        });
      } catch (error) {
        if (error instanceof HttpException) {
          const body = error.getResponse();

          throw new HttpException(
            typeof body === 'object'
              ? { ...body, line_no: line.line_no }
              : { message: body, line_no: line.line_no },
            error.getStatus(),
          );
        }

        throw error;
      }

      if (reading && !reading.consumed_at) {
        await this.consume(
          reading.id,
          'goods_receipt',
          args.receiptId,
          args.userId,
          null,
          trx,
        );
      }
    }
  }

  /*
   * Goods receipt: compare the weighed quantity with what the supplier
   * declared, using the item tolerance (default 2 percent). Read-only: the
   * receipt line then calls consume() with purpose goods_receipt.
   */
  async checkGoodsReceipt(dto: GoodsReceiptCheckDto, scope: DataScope) {
    const reading = await this.db()('scl_readings')
      .withSchema(APP)
      .where({ id: dto.reading_id })
      .select<ReadingRow[]>('*')
      .first();

    if (!reading) {
      throw new NotFoundException({
        code: 'SCL_READING_NOT_FOUND',
        message: 'Reading was not found.',
      });
    }

    assertBranchInScope(scope, reading.branch_id);

    if (reading.consumed_at) {
      throw new ConflictException({
        code: 'SCL_READING_ALREADY_USED',
        message: 'This weight was already used.',
      });
    }

    const config = await this.db()('scl_item_weigh_config')
      .withSchema(APP)
      .where({ scope: 'inventory', item_id: dto.item_id })
      .select<ItemWeighRow[]>('*')
      .first();
    const tolerance = new Decimal(config?.tolerance_pct ?? DEFAULT_TOLERANCE);
    const weighed = convertWeight(reading.net, reading.unit, dto.declared_unit);
    const declared = new Decimal(dto.declared_qty);
    const diff = weighed.minus(declared);
    const diffPct = declared.isZero()
      ? new Decimal(100)
      : diff.abs().div(declared).times(100);

    return {
      reading_id: reading.id,
      unit: dto.declared_unit,
      weighed_qty: weighed.toFixed(4),
      declared_qty: declared.toFixed(4),
      difference: diff.toFixed(4),
      difference_pct: diffPct.toFixed(2),
      tolerance_pct: tolerance.toFixed(2),
      within_tolerance: diffPct.lte(tolerance),
    };
  }
}
