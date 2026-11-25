import { DatabaseService } from '../../../../database/database.service';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import type { Row } from '../../common/rows';
import type { ExporterDef } from '../export.types';

import { col, fd } from './helpers';

/*
 * T1_REPORTS_IO: exports that mirror the two opening-balance importers
 * (import/importers.t1.ts): what was loaded as opening stock and as the
 * opening journal entry, in the same columns as the import template.
 */

const MAX_ROWS = 20000;

function scopeSql(
  column: string,
  scope: DataScope,
): { sql: string; params: string[] } {
  if (scope.all_branches) {
    return scope.excluded_branch_ids.length > 0
      ? {
          sql: ` AND (${column} IS NULL OR ${column} <> ALL(?::uuid[]))`,
          params: [`{${scope.excluded_branch_ids.join(',')}}`],
        }
      : { sql: '', params: [] };
  }

  return scope.branch_ids.length === 0
    ? { sql: ' AND false', params: [] }
    : {
        sql: ` AND ${column} = ANY(?::uuid[])`,
        params: [`{${scope.branch_ids.join(',')}}`],
      };
}

export const T1_EXPORTERS: ExporterDef[] = [
  {
    key: 'opening-stock',
    title: 'Opening stock',
    title_ar: 'أرصدة المخزون الافتتاحية',
    module: 'inventory',
    permission: 'inv.movement.view',
    filters: [fd('warehouse_id', 'uuid', 'One warehouse.')],
    load: async (filters, ctx) => {
      const db = ctx.get(DatabaseService).getConnection();
      const branch = scopeSql('m.branch_id', ctx.scope);
      const params: string[] = [...branch.params];
      let extra = '';

      if (filters.warehouse_id) {
        extra = ' AND m.warehouse_id = ?';
        params.push(filters.warehouse_id);
      }

      const result = await db.raw<{ rows: Row[] }>(
        `SELECT i.sku, w.code AS warehouse_code, u.code AS uom_code, m.qty_entered::numeric(18,4)::text AS qty,
                m.unit_cost::numeric(18,4)::text AS unit_cost, b.batch_no, to_char(b.expiry_date, 'YYYY-MM-DD') AS expiry_date,
                to_char(m.server_received_at, 'YYYY-MM-DD HH24:MI') AS loaded_at
           FROM app.inv_stock_movements m
           JOIN app.inv_items i ON i.id = m.item_id
           JOIN app.warehouses w ON w.id = m.warehouse_id
           JOIN app.uom_units u ON u.id = m.uom_entered_id
           LEFT JOIN app.inv_batches b ON b.id = m.batch_id
          WHERE m.source_type = 'opening_balance'${branch.sql}${extra}
          ORDER BY m.server_received_at, i.sku
          LIMIT ${String(MAX_ROWS)}`,
        params,
      );

      return {
        truncated: result.rows.length >= MAX_ROWS,
        sheets: [
          {
            name: 'Opening stock',
            name_ar: 'المخزون الافتتاحي',
            rows: result.rows,
            columns: [
              col('sku', 'sku', 'رمز الصنف'),
              col('warehouse_code', 'warehouse_code', 'رمز المستودع'),
              col('uom_code', 'uom_code', 'الوحدة'),
              col('qty', 'qty', 'الكمية', 'number'),
              col('unit_cost', 'unit_cost', 'تكلفة الوحدة', 'money'),
              col('batch_no', 'batch_no', 'رقم الدفعة'),
              col('expiry_date', 'expiry_date', 'تاريخ الانتهاء'),
              col('loaded_at', 'loaded_at', 'وقت التحميل'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'journal-opening-balances',
    title: 'Journal opening balances',
    title_ar: 'الأرصدة الافتتاحية (قيد الافتتاح)',
    module: 'accounting',
    permission: 'acc.journal-entry.view',
    filters: [fd('book_branch_id', 'uuid', 'One accounting book.')],
    load: async (filters, ctx) => {
      const db = ctx.get(DatabaseService).getConnection();
      const branch = scopeSql('e.book_branch_id', ctx.scope);
      const params: string[] = [...branch.params];
      let extra = '';

      if (filters.book_branch_id) {
        extra = ' AND e.book_branch_id = ?';
        params.push(filters.book_branch_id);
      }

      const result = await db.raw<{ rows: Row[] }>(
        `SELECT bb.code AS book_branch_code, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, a.code AS account_code, a.name AS account_name,
                l.debit::numeric(18,4)::text AS debit, l.credit::numeric(18,4)::text AS credit, l.description, e.status
           FROM app.acc_journal_entries e
           JOIN app.acc_journal_lines l ON l.entry_id = e.id
           JOIN app.acc_accounts a ON a.id = l.account_id
           JOIN app.branches bb ON bb.id = e.book_branch_id
          WHERE e.entry_type = 'opening'${branch.sql}${extra}
          ORDER BY bb.code, e.entry_date, a.code
          LIMIT ${String(MAX_ROWS)}`,
        params,
      );

      return {
        truncated: result.rows.length >= MAX_ROWS,
        sheets: [
          {
            name: 'Opening entry',
            name_ar: 'قيد الافتتاح',
            rows: result.rows,
            columns: [
              col('book_branch_code', 'book_branch_code', 'رمز فرع الدفتر'),
              col('entry_date', 'entry_date', 'تاريخ القيد'),
              col('account_code', 'account_code', 'رمز الحساب'),
              col('account_name', 'account_name', 'اسم الحساب'),
              col('debit', 'debit', 'مدين', 'money'),
              col('credit', 'credit', 'دائن', 'money'),
              col('description', 'description', 'البيان'),
              col('status', 'status', 'الحالة'),
            ],
          },
        ],
      };
    },
  },
];
