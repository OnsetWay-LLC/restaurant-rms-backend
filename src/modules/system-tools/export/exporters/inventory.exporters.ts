import { InventoryItemsService } from '../../../inventory/items/inventory-items.service';
import { ListInventoryItemsQueryDto } from '../../../inventory/items/dto/list-inventory-items-query.dto';
import { ListStockBalancesQueryDto } from '../../../inventory/stock-movements/dto/list-stock-balances-query.dto';
import { StockMovementsService } from '../../../inventory/stock-movements/stock-movements.service';
import type { ExporterDef } from '../export.types';

import { BRANCH_FILTER, col, fd } from './helpers';

export const INVENTORY_EXPORTERS: ExporterDef[] = [
  {
    key: 'inventory-items',
    title: 'Inventory items',
    title_ar: 'أصناف المخزون',
    module: 'inventory',
    permission: 'inv.item.view',
    filters: [
      fd('search', 'string', 'SKU or name.'),
      fd('status', 'enum', 'active (default) | archived.'),
      BRANCH_FILTER,
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(InventoryItemsService);
      const { rows, truncated } = await ctx.pages(
        ListInventoryItemsQueryDto,
        filters,
        100,
        (query) => service.getItems(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Items',
            name_ar: 'الأصناف',
            rows,
            columns: [
              col('sku', 'SKU', 'الرمز'),
              col('name', 'Name', 'الاسم', 'text', { width: 36 }),
              col('base_uom_id', 'Base unit', 'وحدة القياس', 'text', {
                lookup: 'uom',
              }),
              col('status', 'Status', 'الحالة'),
              col('costing_method', 'Costing method', 'طريقة التكلفة'),
              col('accounting_class', 'Accounting class', 'التصنيف المحاسبي'),
              col(
                'moving_avg_cost',
                'Moving avg cost',
                'متوسط التكلفة',
                'money',
              ),
              col('reorder_level', 'Reorder level', 'حد إعادة الطلب', 'number'),
              col('reorder_qty', 'Reorder qty', 'كمية إعادة الطلب', 'number'),
              col(
                'requires_batch_tracking',
                'Batch tracked',
                'تتبع الدُفعات',
                'boolean',
              ),
              col(
                'allow_negative_stock',
                'Allow negative',
                'يسمح بالسالب',
                'boolean',
              ),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('created_at', 'Created at', 'تاريخ الإنشاء', 'datetime'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'stock-balances',
    title: 'Stock balances',
    title_ar: 'أرصدة المخزون',
    module: 'inventory',
    permission: 'inv.balance.view',
    filters: [
      fd('item_id', 'uuid', 'One item.'),
      BRANCH_FILTER,
      fd('warehouse_id', 'uuid', 'One warehouse.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(StockMovementsService);
      const { rows, truncated } = await ctx.pages(
        ListStockBalancesQueryDto,
        filters,
        100,
        (query) => service.getBalances(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Balances',
            name_ar: 'الأرصدة',
            rows,
            columns: [
              col('sku', 'SKU', 'الرمز'),
              col('item_name', 'Item', 'الصنف', 'text', { width: 36 }),
              col('warehouse_id', 'Warehouse', 'المستودع', 'text', {
                lookup: 'warehouse',
              }),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('base_uom_id', 'Unit', 'الوحدة', 'text', { lookup: 'uom' }),
              col('qty_on_hand', 'Qty on hand', 'الكمية المتوفرة', 'number'),
            ],
          },
        ],
      };
    },
  },
];
