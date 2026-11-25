import { CreateInventoryItemDto } from '../../inventory/items/dto/create-inventory-item.dto';
import { InventoryItemsService } from '../../inventory/items/inventory-items.service';
import { CreateCustomerDto } from '../../crm/dto/customer.dto';
import { CustomersService } from '../../crm/customers/customers.service';
import { CreateSupplierDto } from '../../purchasing/suppliers/dto/create-supplier.dto';
import { SuppliersService } from '../../purchasing/suppliers/suppliers.service';

import { N3_IMPORTERS } from './importers.n3';
import { T1_IMPORTERS } from './importers.t1';

import type {
  ImportColumn,
  ImportContext,
  ImporterDef,
  ImportRowIssue,
  PreparedRow,
} from './import.types';

function column(
  name: string,
  required: boolean,
  description: string,
  description_ar: string,
  example: string,
): ImportColumn {
  return { name, required, description, description_ar, example };
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'نعم']);
const FALSE_WORDS = new Set(['false', 'no', 'n', '0', 'لا']);

function readBoolean(
  row: Record<string, string>,
  name: string,
  errors: ImportRowIssue[],
): boolean | undefined {
  const raw = (row[name] ?? '').trim().toLowerCase();

  if (raw === '') {
    return undefined;
  }

  if (TRUE_WORDS.has(raw)) {
    return true;
  }

  if (FALSE_WORDS.has(raw)) {
    return false;
  }

  errors.push({ column: name, message: `${name} must be true or false.` });

  return undefined;
}

function readInteger(
  row: Record<string, string>,
  name: string,
  errors: ImportRowIssue[],
): number | undefined {
  const raw = (row[name] ?? '').trim();

  if (raw === '') {
    return undefined;
  }

  if (!/^-?\d+$/.test(raw)) {
    errors.push({ column: name, message: `${name} must be a whole number.` });

    return undefined;
  }

  return Number(raw);
}

function put(
  target: Record<string, unknown>,
  name: string,
  value: string | undefined,
): void {
  const text = (value ?? '').trim();

  if (text !== '') {
    target[name] = text;
  }
}

/* code -> id map of one lookup table, loaded once per run */
async function codeMap(
  ctx: ImportContext,
  table: 'uom_units' | 'branches',
): Promise<Map<string, string>> {
  const cached = ctx.cache.get(table);

  if (cached) {
    return cached;
  }

  const rows = await ctx
    .db(table)
    .withSchema('app')
    .select<{ id: string; code: string }[]>('id', 'code');
  const map = new Map<string, string>();

  for (const row of rows) {
    map.set(row.code.toLowerCase(), row.id);
  }

  ctx.cache.set(table, map);

  return map;
}

function digits(value: string): string {
  return value.replace(/\D/g, '').replace(/^0+/, '');
}

export const IMPORTERS: ImporterDef[] = [
  {
    key: 'inventory-items',
    title: 'Inventory items',
    title_ar: 'أصناف المخزون',
    module: 'inventory',
    permission: 'inv.item.configure',
    permissionScope: 'tenant',
    dto: CreateInventoryItemDto,
    columns: [
      column(
        'sku',
        true,
        'Unique item code (upper-cased).',
        'رمز الصنف الفريد',
        'TOM-001',
      ),
      column('name', true, 'Item name.', 'اسم الصنف', 'Tomato'),
      column(
        'base_uom_code',
        true,
        'Code of an existing unit of measure.',
        'رمز وحدة القياس الموجودة',
        'KG',
      ),
      column(
        'costing_method',
        false,
        'fifo | weighted_average.',
        'طريقة التكلفة',
        'weighted_average',
      ),
      column(
        'accounting_class',
        false,
        'food | beverage | packaging.',
        'التصنيف المحاسبي',
        'food',
      ),
      column(
        'allow_negative_stock',
        false,
        'true | false (owner only).',
        'السماح بالرصيد السالب',
        'false',
      ),
      column(
        'branch_code',
        false,
        'Branch code for a branch-only item; empty = whole restaurant.',
        'رمز الفرع',
        '',
      ),
    ],
    prepare: async (row, ctx): Promise<PreparedRow> => {
      const errors: ImportRowIssue[] = [];
      const input: Record<string, unknown> = {};

      put(input, 'sku', row.sku);
      put(input, 'name', row.name);
      put(input, 'costing_method', row.costing_method?.trim().toLowerCase());
      put(
        input,
        'accounting_class',
        row.accounting_class?.trim().toLowerCase(),
      );

      const negative = readBoolean(row, 'allow_negative_stock', errors);

      if (negative !== undefined) {
        input.allow_negative_stock = negative;
      }

      const uomCode = (row.base_uom_code ?? '').trim();

      if (uomCode !== '') {
        const id = (await codeMap(ctx, 'uom_units')).get(uomCode.toLowerCase());

        if (id) {
          input.base_uom_id = id;
        } else {
          errors.push({
            column: 'base_uom_code',
            message: `Unit '${uomCode}' does not exist.`,
          });
        }
      } else {
        errors.push({
          column: 'base_uom_code',
          message: 'base_uom_code is required.',
        });
      }

      const branchCode = (row.branch_code ?? '').trim();

      if (branchCode !== '') {
        const id = (await codeMap(ctx, 'branches')).get(
          branchCode.toLowerCase(),
        );

        if (id) {
          input.branch_id = id;
        } else {
          errors.push({
            column: 'branch_code',
            message: `Branch '${branchCode}' does not exist.`,
          });
        }
      }

      return {
        input,
        errors,
        uniqueKey: (row.sku ?? '').trim().toUpperCase() || undefined,
      };
    },
    create: async (dto, ctx): Promise<string | null> => {
      const item = await ctx
        .get(InventoryItemsService)
        .createItem(dto as CreateInventoryItemDto, ctx.user);

      return item.id;
    },
  },
  {
    key: 'suppliers',
    title: 'Suppliers',
    title_ar: 'الموردون',
    module: 'purchasing',
    permission: 'pur.supplier.create',
    permissionScope: 'tenant',
    dto: CreateSupplierDto,
    columns: [
      column('name', true, 'Supplier name.', 'اسم المورد', 'Al Noor Foods'),
      column(
        'tax_registration_no',
        false,
        'Tax registration number.',
        'الرقم الضريبي',
        '123456789',
      ),
      column('phone', false, 'Phone.', 'الهاتف', '0791234567'),
      column(
        'email',
        false,
        'Email.',
        'البريد الإلكتروني',
        'sales@alnoor.example',
      ),
      column(
        'payment_terms_days',
        false,
        'Payment terms, 0..365 days.',
        'مدة السداد بالأيام',
        '30',
      ),
      column('category', false, 'Free category.', 'التصنيف', 'vegetables'),
    ],
    prepare: (row): Promise<PreparedRow> => {
      const errors: ImportRowIssue[] = [];
      const input: Record<string, unknown> = {};

      put(input, 'name', row.name);
      put(input, 'tax_registration_no', row.tax_registration_no);
      put(input, 'phone', row.phone);
      put(input, 'email', row.email);
      put(input, 'category', row.category);

      const terms = readInteger(row, 'payment_terms_days', errors);

      if (terms !== undefined) {
        input.payment_terms_days = terms;
      }

      return Promise.resolve({
        input,
        errors,
        uniqueKey: (row.name ?? '').trim().toLowerCase() || undefined,
      });
    },
    create: async (dto, ctx): Promise<string | null> => {
      const supplier = await ctx
        .get(SuppliersService)
        .createSupplier(dto as CreateSupplierDto, ctx.user.claims.sub);

      return supplier.id;
    },
  },
  {
    key: 'customers',
    title: 'Customers (CRM)',
    title_ar: 'العملاء (CRM)',
    module: 'crm',
    permission: 'crm.customer.create',
    permissionScope: 'any',
    dto: CreateCustomerDto,
    columns: [
      column(
        'phone',
        true,
        'Mobile number (any format).',
        'رقم الهاتف',
        '0791234567',
      ),
      column('name', true, 'Customer name.', 'اسم العميل', 'Ahmad Ali'),
      column(
        'consent_given',
        true,
        'true = the customer agreed to data processing (required by law).',
        'موافقة العميل على معالجة البيانات',
        'true',
      ),
      column(
        'consent_source',
        false,
        'How the consent was taken (see CRM contract).',
        'مصدر الموافقة',
        'import',
      ),
      column(
        'consent_version',
        false,
        'Consent text version.',
        'نسخة نص الموافقة',
        'v1',
      ),
      column(
        'email',
        false,
        'Email.',
        'البريد الإلكتروني',
        'ahmad@example.com',
      ),
      column(
        'dob',
        false,
        'Date of birth YYYY-MM-DD.',
        'تاريخ الميلاد',
        '1990-05-17',
      ),
      column('gender', false, 'male | female | other.', 'الجنس', 'male'),
      column(
        'acquisition_source',
        false,
        'Where the customer came from.',
        'مصدر العميل',
        'walk-in',
      ),
    ],
    prepare: (row): Promise<PreparedRow> => {
      const errors: ImportRowIssue[] = [];
      const input: Record<string, unknown> = {};

      put(input, 'phone', row.phone);
      put(input, 'name', row.name);
      put(input, 'email', row.email);
      put(input, 'dob', row.dob);
      put(input, 'gender', row.gender?.trim().toLowerCase());
      put(input, 'acquisition_source', row.acquisition_source);
      put(input, 'consent_source', row.consent_source?.trim().toLowerCase());
      put(input, 'consent_version', row.consent_version);

      const consent = readBoolean(row, 'consent_given', errors);

      if (consent !== undefined) {
        input.consent_given = consent;
      }

      const phone = digits(row.phone ?? '');

      return Promise.resolve({
        input,
        errors,
        uniqueKey: phone.length > 0 ? phone : undefined,
      });
    },
    create: async (dto, ctx): Promise<string | null> => {
      const result: unknown = await ctx
        .get(CustomersService)
        .create(dto as CreateCustomerDto, ctx.user);

      if (typeof result === 'object' && result !== null && 'id' in result) {
        const id = result.id;

        return typeof id === 'string' ? id : null;
      }

      return null;
    },
  },
];

/* N3_EXPORTS: users, employees, units, warehouses, branches, profile, accounts, recipes ... */
IMPORTERS.push(...N3_IMPORTERS);
IMPORTERS.push(...T1_IMPORTERS);
