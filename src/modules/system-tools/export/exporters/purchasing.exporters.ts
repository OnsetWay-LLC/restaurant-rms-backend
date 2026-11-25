import { ListPurchaseInvoicesQueryDto } from '../../../purchasing/invoices/dto/list-purchase-invoices-query.dto';
import { PurchaseInvoicesService } from '../../../purchasing/invoices/purchase-invoices.service';
import { ListPurchaseOrdersQueryDto } from '../../../purchasing/orders/dto/list-purchase-orders-query.dto';
import { PurchaseOrdersService } from '../../../purchasing/orders/purchase-orders.service';
import { ListSupplierPaymentsQueryDto } from '../../../purchasing/payments/dto/list-supplier-payments-query.dto';
import { SupplierPaymentsService } from '../../../purchasing/payments/supplier-payments.service';
import { PurchaseReportQueryDto } from '../../../purchasing/reports/dto/purchase-reports-query.dto';
import { PurchaseReportsService } from '../../../purchasing/reports/purchase-reports.service';
import { ListSuppliersQueryDto } from '../../../purchasing/suppliers/dto/list-suppliers-query.dto';
import { SuppliersService } from '../../../purchasing/suppliers/suppliers.service';
import { isRecord, unwrapItems } from '../../common/rows';
import type { Row } from '../../common/rows';
import type { ExporterDef } from '../export.types';

import { BRANCH_FILTER, FROM_FILTER, TO_FILTER, col, fd } from './helpers';

export const PURCHASING_EXPORTERS: ExporterDef[] = [
  {
    key: 'suppliers',
    title: 'Suppliers',
    title_ar: 'الموردون',
    module: 'purchasing',
    permission: 'pur.supplier.view',
    filters: [
      fd('search', 'string', 'Code, name, phone or tax number.'),
      fd('status', 'enum', 'active | inactive | blacklisted.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(SuppliersService);
      const { rows, truncated } = await ctx.pages(
        ListSuppliersQueryDto,
        filters,
        100,
        (query) => service.listSuppliers(query),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Suppliers',
            name_ar: 'الموردون',
            rows,
            columns: [
              col('code', 'Code', 'الرمز'),
              col('name', 'Name', 'الاسم', 'text', { width: 36 }),
              col('tax_registration_no', 'Tax no.', 'الرقم الضريبي'),
              col('phone', 'Phone', 'الهاتف'),
              col('email', 'Email', 'البريد'),
              col(
                'payment_terms_days',
                'Terms (days)',
                'مدة السداد (يوم)',
                'integer',
              ),
              col('category', 'Category', 'التصنيف'),
              col('status', 'Status', 'الحالة'),
              col('payable_account_code', 'Payable account', 'حساب الذمم'),
              col('created_at', 'Created at', 'تاريخ الإنشاء', 'datetime'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'purchase-orders',
    title: 'Purchase orders',
    title_ar: 'أوامر الشراء',
    module: 'purchasing',
    permission: 'pur.order.view',
    filters: [
      fd('status', 'enum', 'Order status.'),
      fd('supplier_id', 'uuid', 'One supplier.'),
      BRANCH_FILTER,
      fd('warehouse_id', 'uuid', 'One warehouse.'),
      fd('search', 'string', 'PO number, supplier name/code, reference.'),
      FROM_FILTER,
      TO_FILTER,
      fd('overdue', 'boolean', 'Only late orders.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(PurchaseOrdersService);
      const { rows, truncated } = await ctx.pages(
        ListPurchaseOrdersQueryDto,
        filters,
        200,
        (query) => service.list(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Purchase orders',
            name_ar: 'أوامر الشراء',
            rows,
            columns: [
              col('po_number', 'PO number', 'رقم الأمر'),
              col('supplier_code', 'Supplier code', 'رمز المورد'),
              col('supplier_name', 'Supplier', 'المورد', 'text', { width: 30 }),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('warehouse_name', 'Warehouse', 'المستودع'),
              col('status', 'Status', 'الحالة'),
              col('order_date', 'Order date', 'تاريخ الأمر', 'date'),
              col('expected_date', 'Expected', 'التسليم المتوقع', 'date'),
              col('currency_code', 'Currency', 'العملة'),
              col('subtotal', 'Subtotal', 'المجموع قبل الضريبة', 'money'),
              col('tax_total', 'Tax', 'الضريبة', 'money'),
              col('total', 'Total', 'الإجمالي', 'money'),
              col('supplier_reference', 'Supplier ref.', 'مرجع المورد'),
              col('notes', 'Notes', 'ملاحظات', 'text', { width: 30 }),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'supplier-invoices',
    title: 'Supplier invoices',
    title_ar: 'فواتير الموردين',
    module: 'purchasing',
    permission: 'pur.invoice.view',
    filters: [
      fd('status', 'enum', 'Invoice status.'),
      fd('supplier_id', 'uuid', 'One supplier.'),
      fd('match_status', 'enum', 'Three-way match status.'),
      fd('payment_status', 'enum', 'unpaid | partial | paid ...'),
      fd('due_from', 'date', 'Due date from.'),
      fd('due_to', 'date', 'Due date to.'),
      fd('search', 'string', 'Invoice number or supplier.'),
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(PurchaseInvoicesService);
      const { rows, truncated } = await ctx.pages(
        ListPurchaseInvoicesQueryDto,
        filters,
        200,
        (query) => service.list(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Supplier invoices',
            name_ar: 'فواتير الموردين',
            rows,
            columns: [
              col('invoice_number', 'Invoice no.', 'رقم الفاتورة'),
              col(
                'supplier_invoice_no',
                'Supplier invoice no.',
                'رقم فاتورة المورد',
              ),
              col('supplier_code', 'Supplier code', 'رمز المورد'),
              col('supplier_name', 'Supplier', 'المورد', 'text', { width: 30 }),
              col('order_number', 'PO', 'أمر الشراء'),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('invoice_date', 'Invoice date', 'تاريخ الفاتورة', 'date'),
              col('due_date', 'Due date', 'تاريخ الاستحقاق', 'date'),
              col('status', 'Status', 'الحالة'),
              col('match_status', 'Match', 'المطابقة'),
              col('payment_status', 'Payment', 'السداد'),
              col('subtotal', 'Subtotal', 'المجموع قبل الضريبة', 'money'),
              col('tax_total', 'Tax', 'الضريبة', 'money'),
              col('total', 'Total', 'الإجمالي', 'money'),
              col('paid_amount', 'Paid', 'المدفوع', 'money'),
              col('credited_amount', 'Credited', 'المخصوم (إشعارات)', 'money'),
              col('balance', 'Balance', 'الرصيد', 'money'),
              col('posted_at', 'Posted at', 'تاريخ الترحيل', 'datetime'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'supplier-payments',
    title: 'Supplier payments',
    title_ar: 'دفعات الموردين',
    module: 'purchasing',
    permission: 'pur.invoice.view',
    filters: [
      fd('supplier_id', 'uuid', 'One supplier.'),
      FROM_FILTER,
      TO_FILTER,
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(SupplierPaymentsService);
      const { rows, truncated } = await ctx.pages(
        ListSupplierPaymentsQueryDto,
        filters,
        200,
        (query) => service.list(query, ctx.scope),
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Supplier payments',
            name_ar: 'دفعات الموردين',
            rows,
            columns: [
              col('voucher_number', 'Voucher no.', 'رقم السند'),
              col('voucher_date', 'Date', 'التاريخ', 'date'),
              col('supplier_name', 'Supplier', 'المورد', 'text', { width: 30 }),
              col('amount', 'Amount', 'المبلغ', 'money'),
              col('allocated_amount', 'Allocated', 'المخصص', 'money'),
              col('unallocated_amount', 'Unallocated', 'غير المخصص', 'money'),
              col('payment_method', 'Method', 'طريقة الدفع'),
              col('reference', 'Reference', 'المرجع'),
              col('status', 'Status', 'الحالة'),
            ],
          },
        ],
      };
    },
  },
  {
    key: 'input-tax-ledger',
    title: 'Input tax ledger (purchases)',
    title_ar: 'سجل ضريبة المشتريات',
    module: 'purchasing',
    permission: 'pur.report.view',
    filters: [
      FROM_FILTER,
      TO_FILTER,
      fd('supplier_id', 'uuid', 'One supplier.'),
      BRANCH_FILTER,
    ],
    load: async (filters, ctx) => {
      const service = ctx.get(PurchaseReportsService);
      let summary: Row[] = [];
      const { rows, truncated } = await ctx.pages(
        PurchaseReportQueryDto,
        filters,
        500,
        async (query) => {
          const result: unknown = await service.inputTaxLedger(
            query,
            ctx.scope,
          );

          if (isRecord(result)) {
            summary = unwrapItems(result.summary).items;
          }

          return result;
        },
      );

      return {
        truncated,
        sheets: [
          {
            name: 'Input tax',
            name_ar: 'ضريبة المشتريات',
            rows,
            columns: [
              col('document_type', 'Type', 'النوع'),
              col('document_number', 'Document', 'المستند'),
              col('document_date', 'Date', 'التاريخ', 'date'),
              col('supplier_name', 'Supplier', 'المورد', 'text', { width: 30 }),
              col('branch_id', 'Branch', 'الفرع', 'text', { lookup: 'branch' }),
              col('tax_group_code', 'Tax group', 'مجموعة الضريبة'),
              col('tax_treatment', 'Treatment', 'المعالجة'),
              col('tax_rate', 'Rate', 'النسبة', 'number'),
              col('net_amount', 'Net', 'الصافي', 'money'),
              col('tax_amount', 'Tax', 'الضريبة', 'money'),
              col('posted_at', 'Posted at', 'تاريخ الترحيل'),
            ],
          },
          {
            name: 'Summary',
            name_ar: 'الملخص',
            rows: summary,
            columns: [
              col('tax_treatment', 'Treatment', 'المعالجة'),
              col('tax_group_code', 'Tax group', 'مجموعة الضريبة'),
              col('tax_rate', 'Rate', 'النسبة', 'number'),
              col('net_amount', 'Net', 'الصافي', 'money'),
              col('tax_amount', 'Tax', 'الضريبة', 'money'),
            ],
          },
        ],
      };
    },
  },
];
