import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readZip } from '../common/zip';

import {
  copyTextLine,
  copyTextValue,
  csvDataCell,
  isExcludedTable,
  isSecretColumn,
  lateForeignKeys,
  loadOrder,
  planExport,
} from './branch-export.plan';
import type {
  ColumnMeta,
  FkMeta,
  SchemaMeta,
  TableMeta,
} from './branch-export.plan';
import { XlsxStreamWriter } from './xlsx-stream-writer';
import { ZipFileWriter } from './zip-file-writer';

function col(name: string, udt = 'text', nullable = true): ColumnMeta {
  return {
    name,
    udt,
    nullable,
    charMax: null,
    generated: false,
    serial: false,
  };
}

function table(name: string, columns: ColumnMeta[]): TableMeta {
  return { name, columns, pk: ['id'] };
}

function fk(child: string, childCol: string, parent: string): FkMeta {
  return {
    name: `${child}_${childCol}_fkey`,
    child,
    parent,
    childCols: [childCol],
    parentCols: ['id'],
    deferrable: false,
  };
}

function schema(): SchemaMeta {
  const tables = new Map<string, TableMeta>();

  for (const t of [
    table('branches', [
      col('id', 'uuid', false),
      col('parent_branch_id', 'uuid'),
    ]),
    table('warehouses', [
      col('id', 'uuid', false),
      col('branch_id', 'uuid', false),
      col('created_by', 'uuid'),
    ]),
    table('whs_locations', [
      col('id', 'uuid', false),
      col('warehouse_id', 'uuid', false),
    ]),
    table('inv_stock_balances', [
      col('id', 'uuid', false),
      col('location_id', 'uuid', false),
      col('item_id', 'uuid', false),
    ]),
    table('inv_items', [col('id', 'uuid', false)]),
    table('sec_users', [
      col('id', 'uuid', false),
      col('password_hash', 'varchar', false),
      col('default_branch_id', 'uuid'),
    ]),
    table('sec_sessions', [
      col('id', 'uuid', false),
      col('user_id', 'uuid', false),
    ]),
    table('future_table', [
      col('id', 'uuid', false),
      col('from_branch_id', 'uuid'),
    ]),
    table('global_note', [col('id', 'uuid', false), col('created_by', 'uuid')]),
  ]) {
    tables.set(t.name, t);
  }

  return {
    tables,
    fks: [
      fk('warehouses', 'branch_id', 'branches'),
      fk('warehouses', 'created_by', 'sec_users'),
      fk('whs_locations', 'warehouse_id', 'warehouses'),
      fk('inv_stock_balances', 'location_id', 'whs_locations'),
      fk('inv_stock_balances', 'item_id', 'inv_items'),
      fk('sec_sessions', 'user_id', 'sec_users'),
      fk('global_note', 'created_by', 'sec_users'),
    ],
  };
}

describe('branch export plan', () => {
  it('finds branch tables from columns and foreign keys, including tables added later', () => {
    const plan = planExport(schema());
    const names = plan.members.map((m) => m.table);

    expect(names).toContain('branches');
    expect(names).toContain('warehouses');
    expect(names).toContain('future_table');
    expect(names).toContain('whs_locations');
    expect(names).toContain('inv_stock_balances');
  });

  it('does not take tables that only point to shared data or to actors', () => {
    const plan = planExport(schema());
    const names = plan.members.map((m) => m.table);

    expect(names).not.toContain('inv_items');
    expect(names).not.toContain('global_note');
    expect(names).not.toContain('sec_users');
    expect(plan.excluded).toContain('sec_sessions');
  });

  it('lists the shared rows that exported rows point to as reference tables', () => {
    const plan = planExport(schema());

    expect(plan.references).toContain('inv_items');
    expect(plan.references).toContain('sec_users');
    expect(plan.references).toContain('branches');
  });

  it('orders parents before children and reports forward foreign keys', () => {
    const meta = schema();
    const order = loadOrder(
      [
        'inv_stock_balances',
        'whs_locations',
        'warehouses',
        'branches',
        'sec_users',
      ],
      meta,
    );

    expect(order.indexOf('branches') < order.indexOf('warehouses')).toBe(true);
    expect(order.indexOf('warehouses') < order.indexOf('whs_locations')).toBe(
      true,
    );
    expect(
      order.indexOf('whs_locations') < order.indexOf('inv_stock_balances'),
    ).toBe(true);

    const late = lateForeignKeys(order, meta, new Set<string>());

    expect(late.every((f) => f.child !== 'whs_locations')).toBe(true);
  });

  it('never exports secret tables and redacts secret text columns', () => {
    expect(isExcludedTable('sec_sessions')).toBe(true);
    expect(isExcludedTable('pos_idempotency_keys')).toBe(true);
    expect(isExcludedTable('pos_orders')).toBe(false);
    expect(isSecretColumn(col('password_hash', 'varchar'))).toBe(true);
    expect(isSecretColumn(col('credentials_enc', 'text'))).toBe(true);
    expect(isSecretColumn(col('tracking_token', 'varchar'))).toBe(true);
    expect(isSecretColumn(col('token_ttl_days', 'int4'))).toBe(false);
    expect(isSecretColumn(col('footprint', 'text'))).toBe(false);
  });
});

describe('branch export value formats', () => {
  it('writes PostgreSQL COPY text', () => {
    expect(copyTextValue(null)).toBe('\\N');
    expect(copyTextValue('a\tb\nc\\d')).toBe('a\\tb\\nc\\\\d');
    expect(copyTextLine(['x', null, ''])).toBe('x\t\\N\t\n');
  });

  it('writes CSV that keeps NULL and empty text apart', () => {
    expect(csvDataCell(null)).toBe('');
    expect(csvDataCell('')).toBe('""');
    expect(csvDataCell('a,"b"')).toBe('"a,""b"""');
    expect(csvDataCell('=1+1')).toBe('=1+1');
  });
});

describe('branch export archives', () => {
  it('streams a ZIP that the reader opens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bx-'));
    const path = join(dir, 'a.zip');

    try {
      const zip = new ZipFileWriter(path);

      await zip.beginEntry('data/one.dat');
      await zip.write('hello\n');
      await zip.write(Buffer.from('world\n'));
      await zip.endEntry();
      await zip.addFile('manifest.json', '{"ok":true}');
      await zip.finish();

      const files = readZip(readFileSync(path));

      expect(files.get('data/one.dat')?.toString('utf8')).toBe(
        'hello\nworld\n',
      );
      expect(files.get('manifest.json')?.toString('utf8')).toBe('{"ok":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('continues a long table on a second sheet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bx-'));
    const path = join(dir, 'a.xlsx');

    try {
      const zip = new ZipFileWriter(path);
      const xlsx = new XlsxStreamWriter(zip, 3);

      await xlsx.beginTable('t', 'Items', [
        { header: 'id', kind: 'number' },
        { header: 'name', kind: 'text' },
      ]);
      await xlsx.writeRows([
        ['1', 'a'],
        ['2', null],
        ['3', 'c<&>'],
        ['4', 'd'],
      ]);
      await xlsx.finish('Index', ['table', 'sheet', 'rows']);

      const files = readZip(readFileSync(path));
      const workbook = files.get('xl/workbook.xml')?.toString('utf8') ?? '';

      expect(workbook).toContain('Items');
      expect(workbook).toContain('Items 2');
      expect(files.get('xl/worksheets/sheet1.xml')?.toString('utf8')).toContain(
        'c&lt;&amp;&gt;',
      );
      expect(xlsx.sheetCount).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
