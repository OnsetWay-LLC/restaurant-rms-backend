import { randomUUID } from 'node:crypto';

import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { CreateStockMovementDto } from '../../inventory/stock-movements/dto/create-stock-movement.dto';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';

import { build, idOf, s, scopeFor } from './importers.n3';
import type { ImporterDef } from './import.types';

/*
 * T1_REPORTS_IO: the two opening-balance imports.
 *
 *  opening-stock             one row = one stock receipt with source_type
 *                            opening_balance and NO supplier, which the
 *                            inventory posting turns into the opening journal
 *                            entry (credit: opening balances). Batch tracked
 *                            items need batch_no + expiry_date. Created through
 *                            StockMovementsService.createMovement (same rules
 *                            as POST /inventory/movements: costing, batches,
 *                            shelves, accounting).
 *  journal-opening-balances  one row = one line of the OPENING journal entry
 *                            of an accounting book. The whole file becomes ONE
 *                            draft entry (is_opening = true) through
 *                            JournalEntriesService.createEntry: it must
 *                            balance, balance sheet accounts only, one per
 *                            book; it is posted from the journal screen like a
 *                            hand entry.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BUFFER_KEY = 't1.journal-opening.lines';
const RESULT_KEY = 't1.journal-opening.result';

/* ------------------------------ journal opening ----------------------- */

export class OpeningLineRowDto {
  @IsUUID()
  account_id!: string;

  @Matches(DATE_RE, { message: 'entry_date must be YYYY-MM-DD' })
  entry_date!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  debit?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  credit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

interface BufferedLine {
  account_id: string;
  entry_date: string;
  debit: number;
  credit: number;
  description: string | null;
}

function parseBuffered(raw: string): BufferedLine | null {
  try {
    const value: unknown = JSON.parse(raw);

    if (typeof value === 'object' && value !== null) {
      const v = value as Record<string, unknown>;

      if (
        typeof v.account_id === 'string' &&
        typeof v.entry_date === 'string' &&
        typeof v.debit === 'number' &&
        typeof v.credit === 'number'
      ) {
        return {
          account_id: v.account_id,
          entry_date: v.entry_date,
          debit: v.debit,
          credit: v.credit,
          description: typeof v.description === 'string' ? v.description : null,
        };
      }
    }
  } catch {
    /* not one of ours */
  }

  return null;
}

const JOURNAL_OPENING = build({
  key: 'journal-opening-balances',
  title: 'Journal opening balances',
  title_ar: 'الأرصدة الافتتاحية (قيد الافتتاح)',
  module: 'accounting',
  permission: 'acc.journal-entry.create',
  permissionScope: 'any',
  dto: OpeningLineRowDto,
  unique: ['book_branch_code', 'account_code'],
  specs: [
    s(
      'entry_date',
      'text',
      'تاريخ قيد الافتتاح (نفس التاريخ لكل الأسطر) YYYY-MM-DD',
      '2026-01-01',
      { required: true },
    ),
    s('debit', 'number', 'مدين (0 أو أكبر)', '1500.000'),
    s('credit', 'number', 'دائن (0 أو أكبر)', '0'),
    s('description', 'text', 'البيان', 'Opening balance'),
  ],
  extra: [
    s(
      'account_code',
      'text',
      'رمز الحساب (من دليل الحسابات، حسابات الميزانية فقط)',
      '1101',
      { required: true },
    ),
    s(
      'book_branch_code',
      'text',
      'رمز الفرع صاحب الدفتر (إن وجد أكثر من دفتر)',
      'BR-01',
    ),
  ],
  after: async (row, ctx, input, errors) => {
    const code = (row.account_code ?? '').trim();
    const book = (row.book_branch_code ?? '').trim();

    if (code === '') return;

    const found = await ctx
      .db('acc_accounts as a')
      .withSchema('app')
      .modify((qb) => {
        if (book !== '') {
          qb.join('app.branches as b', 'b.id', 'a.book_branch_id').whereRaw(
            'lower(b.code) = lower(?)',
            [book],
          );
        }
      })
      .where('a.code', code)
      .select<{ id: string }[]>('a.id')
      .limit(2);

    if (found.length === 0)
      errors.push({
        column: 'account_code',
        message: `Account '${code}' was not found${book !== '' ? ` in book '${book}'` : ''}.`,
      });
    else if (found.length > 1)
      errors.push({
        column: 'account_code',
        message: `Account '${code}' exists in more than one book: fill book_branch_code.`,
      });
    else input.account_id = found[0].id;

    const debit = typeof input.debit === 'number' ? input.debit : 0;
    const credit = typeof input.credit === 'number' ? input.credit : 0;

    if ((debit > 0 && credit > 0) || (debit === 0 && credit === 0)) {
      errors.push({
        column: 'debit',
        message: 'A line has either a debit or a credit greater than zero.',
      });
    }

    if (
      errors.length === 0 &&
      typeof input.account_id === 'string' &&
      typeof input.entry_date === 'string'
    ) {
      const buffer = ctx.cache.get(BUFFER_KEY) ?? new Map<string, string>();

      buffer.set(
        String(buffer.size),
        JSON.stringify({
          account_id: input.account_id,
          entry_date: input.entry_date,
          debit,
          credit,
          description: input.description ?? null,
        }),
      );
      ctx.cache.set(BUFFER_KEY, buffer);
    }
  },
  create: async (_dto, ctx) => {
    const done = ctx.cache.get(RESULT_KEY)?.get('id');

    if (done) return done;

    const lines = [...(ctx.cache.get(BUFFER_KEY)?.values() ?? [])]
      .map(parseBuffered)
      .filter((l): l is BufferedLine => l !== null);
    const dates = new Set(lines.map((l) => l.entry_date));

    if (dates.size > 1) {
      throw new Error(
        'Every line of the opening entry must have the same entry_date.',
      );
    }

    const created = await ctx.get(JournalEntriesService).createEntry(
      {
        entry_date: lines[0]?.entry_date ?? '',
        description: 'Opening balances (data import)',
        is_opening: true,
        lines: lines.map((l) => ({
          account_id: l.account_id,
          debit: l.debit > 0 ? l.debit : undefined,
          credit: l.credit > 0 ? l.credit : undefined,
          description: l.description ?? undefined,
        })),
      },
      ctx.user,
    );
    const id = idOf(created) ?? '';

    ctx.cache.set(RESULT_KEY, new Map([['id', id]]));

    return id === '' ? null : id;
  },
});

/* ------------------------------ opening stock ------------------------- */

const OPENING_STOCK = build({
  key: 'opening-stock',
  title: 'Opening stock',
  title_ar: 'أرصدة المخزون الافتتاحية',
  module: 'inventory',
  permission: 'inv.movement.create',
  permissionScope: 'any',
  dto: CreateStockMovementDto,
  unique: ['sku', 'warehouse_code', 'batch_no'],
  specs: [
    s('sku', 'ref', 'رمز الصنف (موجود مسبقاً)', 'FLOUR-001', {
      required: true,
      target: 'item_id',
      ref: { table: 'inv_items', key: 'sku' },
    }),
    s('warehouse_code', 'ref', 'رمز المستودع (موجود مسبقاً)', 'WH-01', {
      required: true,
      target: 'warehouse_id',
      ref: { table: 'warehouses', key: 'code' },
    }),
    s('qty', 'number', 'الكمية الافتتاحية (أكبر من صفر)', '25', {
      required: true,
    }),
    s('unit_cost', 'number', 'تكلفة الوحدة (0 أو أكبر)', '1.250', {
      required: true,
    }),
    s(
      'uom_code',
      'ref',
      'وحدة الكمية (الافتراضي: الوحدة الأساسية للصنف)',
      'KG',
      { target: 'uom_id', ref: { table: 'uom_units', key: 'code' } },
    ),
    s(
      'batch_no',
      'text',
      'رقم الدفعة (إلزامي للأصناف ذات الدفعات)',
      'B-2026-01',
    ),
    s(
      'expiry_date',
      'text',
      'تاريخ الانتهاء YYYY-MM-DD (إلزامي مع الدفعة)',
      '2027-01-31',
    ),
  ],
  extra: [
    s('location_code', 'text', 'رمز الرف داخل المستودع (اختياري)', 'A-01'),
  ],
  after: async (row, ctx, input, errors) => {
    input.movement_type = 'receive';
    input.source_type = 'opening_balance';
    input.reason = 'Opening stock (data import)';

    if (typeof input.qty === 'number' && input.qty <= 0)
      errors.push({ column: 'qty', message: 'qty must be greater than zero.' });
    if (typeof input.unit_cost === 'number' && input.unit_cost < 0)
      errors.push({
        column: 'unit_cost',
        message: 'unit_cost cannot be negative.',
      });

    if (
      typeof input.expiry_date === 'string' &&
      !DATE_RE.test(input.expiry_date)
    ) {
      errors.push({
        column: 'expiry_date',
        message: 'expiry_date must be YYYY-MM-DD.',
      });
    }

    if (typeof input.item_id === 'string' && input.uom_id === undefined) {
      const item = await ctx
        .db('inv_items')
        .withSchema('app')
        .where({ id: input.item_id })
        .select<{ base_uom_id: string }[]>('base_uom_id')
        .first();

      if (item) input.uom_id = item.base_uom_id;
    }

    const location = (row.location_code ?? '').trim();

    if (location !== '' && typeof input.warehouse_id === 'string') {
      const shelf = await ctx
        .db('whs_locations')
        .withSchema('app')
        .where({ warehouse_id: input.warehouse_id })
        .whereRaw('lower(code) = lower(?)', [location])
        .select<{ id: string }[]>('id')
        .first();

      if (shelf) input.location_id = shelf.id;
      else
        errors.push({
          column: 'location_code',
          message: `Location '${location}' was not found in this warehouse.`,
        });
    }
  },
  create: async (dto, ctx) => {
    const result = await ctx
      .get(StockMovementsService)
      .createMovement(
        dto,
        randomUUID(),
        ctx.user.claims.sub,
        scopeFor(ctx, 'inv.movement.create'),
        ctx.user.authorization.assignments,
      );

    return result.movement_group_id;
  },
});

export const T1_IMPORTERS: ImporterDef[] = [OPENING_STOCK, JOURNAL_OPENING];
