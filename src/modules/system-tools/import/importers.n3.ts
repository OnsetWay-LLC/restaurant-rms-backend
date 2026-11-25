import { randomBytes } from 'node:crypto';

import type { Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { AccountsService } from '../../accounting/accounts/accounts.service';
import { CreateAccountDto } from '../../accounting/accounts/dto/create-account.dto';
import { CreateEmployeeDto } from '../../hr/employees/dto/create-employee.dto';
import { EmployeesService } from '../../hr/employees/employees.service';
import { CreateWarehouseDto } from '../../inventory/warehouses/dto/create-warehouse.dto';
import { WarehousesService } from '../../inventory/warehouses/warehouses.service';
import { CreateBranchDto } from '../../organization/branches/dto/create-branch.dto';
import { BranchesService } from '../../organization/branches/branches.service';
import { UpdateRestaurantDto } from '../../organization/restaurant/dto/update-restaurant.dto';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import { CreateRecipeDto } from '../../recipes/dto/recipe.dto';
import { RecipeBookService } from '../../recipes/recipe-book.service';
import { CreateSecurityUserDto } from '../../security-access/dto/create-security-user.dto';
import { SecurityAccessService } from '../../security-access/security-access.service';
import { CreateUomCategoryDto } from '../../uom/dto/create-uom-category.dto';
import { CreateUomUnitDto } from '../../uom/dto/create-uom-unit.dto';
import { UomCategoriesService } from '../../uom/uom-categories.service';
import { UomUnitsService } from '../../uom/uom-units.service';

import type {
  ImportColumn,
  ImportContext,
  ImporterDef,
  ImportRowIssue,
  PreparedRow,
} from './import.types';

/*
 * N3_EXPORTS: service-based importers for the masters whose creation rules
 * live in a module service (limits, uniqueness, audit, e-mail verification,
 * accounting books ...). Same contract as importers.ts; the entries are
 * appended to IMPORTERS there. Each importer is a small declarative spec:
 * column -> DTO field, how to read it, and one `create` that calls the
 * module service exactly as its controller does.
 */

export type Kind = 'text' | 'int' | 'number' | 'bool' | 'enum' | 'list' | 'ref';

export interface Spec {
  /* header in the file (snake_case) */
  name: string;
  /* DTO field written */
  target: string;
  kind: Kind;
  required?: boolean;
  /* enum / list members (lower case) */
  values?: readonly string[];
  /* code lookup: table (schema app) and the column holding the code in the file */
  ref?: { table: string; key: string };
  upper?: boolean;
  lower?: boolean;
  desc: string;
  ar: string;
  example: string;
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'نعم']);
const FALSE_WORDS = new Set(['false', 'no', 'n', '0', 'لا']);

export function s(
  name: string,
  kind: Kind,
  ar: string,
  example: string,
  extra: Partial<Spec> = {},
): Spec {
  return { name, target: name, kind, desc: ar, ar, example, ...extra };
}

function toColumn(spec: Spec): ImportColumn {
  return {
    name: spec.name,
    required: spec.required === true,
    description:
      spec.kind === 'ref'
        ? `Code of an existing row (${spec.ref?.table ?? ''}.${spec.ref?.key ?? ''}).`
        : spec.values
          ? `One of: ${spec.values.join(' | ')}.`
          : spec.desc,
    description_ar: spec.ar,
    example: spec.example,
  };
}

/* key -> ids of one lookup table, loaded once per run (the cache object of the run is the key) */
const LOOKUPS = new WeakMap<object, Map<string, Map<string, string[]>>>();

async function lookup(
  ctx: ImportContext,
  table: string,
  key: string,
): Promise<Map<string, string[]>> {
  let store = LOOKUPS.get(ctx.cache);

  if (!store) {
    store = new Map();
    LOOKUPS.set(ctx.cache, store);
  }

  const cacheKey = `${table}.${key}`;
  const cached = store.get(cacheKey);

  if (cached) {
    return cached;
  }

  const rows = await ctx
    .db(table)
    .withSchema('app')
    .select<Record<string, unknown>[]>('id', key);
  const grouped = new Map<string, string[]>();

  for (const row of rows) {
    const code = row[key];
    const id = row.id;

    if (
      (typeof code === 'string' || typeof code === 'number') &&
      typeof id === 'string'
    ) {
      const k = String(code).toLowerCase();

      grouped.set(k, [...(grouped.get(k) ?? []), id]);
    }
  }

  store.set(cacheKey, grouped);

  return grouped;
}

async function readSpecs(
  specs: Spec[],
  row: Record<string, string>,
  ctx: ImportContext,
  input: Record<string, unknown>,
  errors: ImportRowIssue[],
): Promise<void> {
  for (const spec of specs) {
    const raw = (row[spec.name] ?? '').trim();

    if (raw === '') {
      if (spec.required)
        errors.push({
          column: spec.name,
          message: `${spec.name} is required.`,
        });

      continue;
    }

    const bad = (message: string): void => {
      errors.push({ column: spec.name, message });
    };

    switch (spec.kind) {
      case 'text':
        input[spec.target] = spec.upper
          ? raw.toUpperCase()
          : spec.lower
            ? raw.toLowerCase()
            : raw;
        break;
      case 'int':
        if (/^-?\d+$/.test(raw)) input[spec.target] = Number(raw);
        else bad(`${spec.name} must be a whole number.`);
        break;
      case 'number':
        if (/^-?\d+(\.\d+)?$/.test(raw)) input[spec.target] = Number(raw);
        else bad(`${spec.name} must be a number.`);
        break;
      case 'bool': {
        const word = raw.toLowerCase();

        if (TRUE_WORDS.has(word)) input[spec.target] = true;
        else if (FALSE_WORDS.has(word)) input[spec.target] = false;
        else bad(`${spec.name} must be true or false.`);
        break;
      }
      case 'enum': {
        const word = raw.toLowerCase();

        if ((spec.values ?? []).includes(word)) input[spec.target] = word;
        else
          bad(
            `${spec.name} must be one of: ${(spec.values ?? []).join(', ')}.`,
          );
        break;
      }
      case 'list': {
        const words = raw
          .split(/[,;|]/)
          .map((w) => w.trim().toLowerCase())
          .filter((w) => w !== '');
        const unknown = spec.values
          ? words.filter((w) => !(spec.values ?? []).includes(w))
          : [];

        if (unknown.length > 0)
          bad(`${spec.name}: unknown value(s) ${unknown.join(', ')}.`);
        else input[spec.target] = words;
        break;
      }
      default: {
        if (!spec.ref) break;

        const ids =
          (await lookup(ctx, spec.ref.table, spec.ref.key)).get(
            raw.toLowerCase(),
          ) ?? [];

        if (ids.length === 0) bad(`${spec.name} '${raw}' was not found.`);
        else if (ids.length > 1)
          bad(`${spec.name} '${raw}' matches more than one row.`);
        else input[spec.target] = ids[0];
      }
    }
  }
}

export interface Def {
  key: string;
  title: string;
  title_ar: string;
  module: string;
  permission: string;
  permissionScope: 'tenant' | 'any';
  dto: Type<object>;
  specs: Spec[];
  /* columns of the file that form the duplicate key inside one file */
  unique: string[];
  /* the file may hold one data row only (profile update) */
  singleRow?: boolean;
  /* extra columns / rules that do not fit a spec */
  extra?: Spec[];
  after?: (
    row: Record<string, string>,
    ctx: ImportContext,
    input: Record<string, unknown>,
    errors: ImportRowIssue[],
  ) => Promise<void>;
  create: (dto: object, ctx: ImportContext) => Promise<string | null>;
}

export function build(def: Def): ImporterDef {
  const all = [...def.specs, ...(def.extra ?? [])];

  return {
    key: def.key,
    title: def.title,
    title_ar: def.title_ar,
    module: def.module,
    permission: def.permission,
    permissionScope: def.permissionScope,
    dto: def.dto,
    columns: all.map(toColumn),
    prepare: async (row, ctx): Promise<PreparedRow> => {
      const errors: ImportRowIssue[] = [];
      const input: Record<string, unknown> = {};

      await readSpecs(def.specs, row, ctx, input, errors);

      if (def.after) await def.after(row, ctx, input, errors);

      const key = def.unique
        .map((name) => (row[name] ?? '').trim().toLowerCase())
        .join('\u0001');

      if (def.singleRow) {
        return { input, errors, uniqueKey: 'single-row' };
      }

      return {
        input,
        errors,
        uniqueKey: key.split('\u0001').join('') === '' ? undefined : key,
      };
    },
    create: def.create,
  };
}

export function scopeFor(ctx: ImportContext, code: string) {
  return new PermissionGuard(new Reflector()).resolveDataScope(
    ctx.user.authorization.assignments,
    code,
  );
}

/* the generated password of an imported user is never shown or stored in clear */
const PASSWORD_PLACEHOLDER = 'Import!Pending1a';

export function idOf(value: unknown): string | null {
  if (typeof value === 'object' && value !== null && 'id' in value) {
    const id = value.id;

    return typeof id === 'string' ? id : null;
  }

  return null;
}

const DIMENSIONS = [
  'weight',
  'volume',
  'count',
  'length',
  'area',
  'time',
  'other',
] as const;
const CONTRACTS = [
  'company_owned',
  'franchise',
  'managed_third_party',
] as const;
const CHANNELS = [
  'dine_in',
  'takeaway',
  'delivery',
  'drive_thru',
  'kiosk',
  'qr_order',
] as const;

/* "SKU:qty:UOM[:shrinkage_pct];SKU:qty:UOM" -> ingredient DTOs */
async function readIngredients(
  raw: string,
  ctx: ImportContext,
  errors: ImportRowIssue[],
): Promise<Record<string, unknown>[]> {
  const items = await lookup(ctx, 'inv_items', 'sku');
  const units = await lookup(ctx, 'uom_units', 'code');
  const out: Record<string, unknown>[] = [];
  const parts = raw
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p !== '');

  parts.forEach((part, index) => {
    const [sku = '', qty = '', uom = '', shrink = ''] = part
      .split(':')
      .map((p) => p.trim());
    const itemIds = items.get(sku.toLowerCase()) ?? [];
    const unitIds = units.get(uom.toLowerCase()) ?? [];

    if (itemIds.length !== 1) {
      errors.push({
        column: 'ingredients',
        message: `Ingredient ${String(index + 1)}: item '${sku}' was not found.`,
      });

      return;
    }

    if (unitIds.length !== 1) {
      errors.push({
        column: 'ingredients',
        message: `Ingredient ${String(index + 1)}: unit '${uom}' was not found or is ambiguous.`,
      });

      return;
    }

    if (!/^\d+(\.\d+)?$/.test(qty) || Number(qty) <= 0) {
      errors.push({
        column: 'ingredients',
        message: `Ingredient ${String(index + 1)}: quantity must be a positive number.`,
      });

      return;
    }

    if (shrink !== '' && !/^\d+(\.\d+)?$/.test(shrink)) {
      errors.push({
        column: 'ingredients',
        message: `Ingredient ${String(index + 1)}: shrinkage must be a number.`,
      });

      return;
    }

    out.push({
      inventory_item_id: itemIds[0],
      net_qty: Number(qty),
      uom_id: unitIds[0],
      ...(shrink !== '' ? { shrinkage_pct: Number(shrink) } : {}),
      sort_order: index,
    });
  });

  return out;
}

export const N3_IMPORTERS: ImporterDef[] = [
  build({
    key: 'uom-categories',
    title: 'Units of measure - categories',
    title_ar: 'فئات وحدات القياس',
    module: 'uom',
    permission: 'uom.category.create',
    permissionScope: 'any',
    dto: CreateUomCategoryDto,
    unique: ['code'],
    specs: [
      s('code', 'text', 'رمز الفئة', 'WEIGHT', { required: true }),
      s('name', 'text', 'اسم الفئة', 'Weight', { required: true }),
      s('dimension', 'enum', 'البعد', 'weight', {
        required: true,
        values: DIMENSIONS,
      }),
    ],
    create: async (dto, ctx) =>
      idOf(
        await ctx
          .get(UomCategoriesService)
          .createCategory(dto as CreateUomCategoryDto),
      ),
  }),
  build({
    key: 'uom-units',
    title: 'Units of measure',
    title_ar: 'وحدات القياس',
    module: 'uom',
    permission: 'uom.unit.create',
    permissionScope: 'any',
    dto: CreateUomUnitDto,
    unique: ['category_code', 'code'],
    specs: [
      s('category_code', 'ref', 'رمز الفئة (موجودة مسبقاً)', 'WEIGHT', {
        required: true,
        target: 'category_id',
        ref: { table: 'uom_categories', key: 'code' },
      }),
      s('code', 'text', 'رمز الوحدة', 'KG', { required: true }),
      s('name', 'text', 'اسم الوحدة', 'Kilogram', { required: true }),
      s('symbol', 'text', 'الرمز المختصر', 'kg', { required: true }),
      s(
        'factor_to_category_base',
        'number',
        'المعامل إلى الوحدة الأساسية للفئة (أكبر من صفر)',
        '1',
        { required: true },
      ),
      s('decimal_places', 'int', 'الخانات العشرية (0-6)', '3'),
      s('allow_fractional', 'bool', 'يقبل الكسور', 'true'),
    ],
    create: async (dto, ctx) =>
      idOf(await ctx.get(UomUnitsService).createUnit(dto as CreateUomUnitDto)),
  }),
  build({
    key: 'warehouses',
    title: 'Warehouses',
    title_ar: 'المستودعات',
    module: 'inventory',
    permission: 'inv.warehouse.create',
    permissionScope: 'any',
    dto: CreateWarehouseDto,
    unique: ['code'],
    specs: [
      s('code', 'text', 'رمز المستودع', 'WH-02', {
        required: true,
        upper: true,
      }),
      s('name', 'text', 'اسم المستودع', 'Kitchen store', { required: true }),
      s(
        'warehouse_type',
        'enum',
        'النوع: parent (رئيسي بلا فرع) | child (تابع لفرع)',
        'child',
        { required: true, values: ['parent', 'child'] },
      ),
      s('branch_code', 'ref', 'رمز الفرع (إلزامي للمستودع التابع)', 'BR-01', {
        target: 'branch_id',
        ref: { table: 'branches', key: 'code' },
      }),
      s('costing_method', 'enum', 'طريقة التكلفة', 'weighted_average', {
        values: ['fifo', 'weighted_average'],
      }),
    ],
    create: async (dto, ctx) =>
      idOf(
        await ctx
          .get(WarehousesService)
          .createWarehouse(dto as CreateWarehouseDto, ctx.user),
      ),
  }),
  build({
    key: 'branches',
    title: 'Branches',
    title_ar: 'الفروع',
    module: 'organization',
    permission: 'org.branch.create',
    permissionScope: 'tenant',
    dto: CreateBranchDto,
    unique: ['code'],
    specs: [
      s('code', 'text', 'رمز الفرع', 'BR-02', { required: true }),
      s('name', 'text', 'اسم الفرع', 'Abdali branch', { required: true }),
      s('contract_type', 'enum', 'نوع العقد', 'company_owned', {
        required: true,
        values: CONTRACTS,
      }),
      s('currency_code', 'text', 'العملة (3 أحرف)', 'JOD', {
        required: true,
        upper: true,
      }),
      s('timezone_code', 'text', 'المنطقة الزمنية', 'Asia/Amman', {
        required: true,
      }),
      s('country_code', 'text', 'الدولة (حرفان)', 'JO', {
        required: true,
        upper: true,
      }),
      s('tax_registration_number', 'text', 'الرقم الضريبي', '123456789', {
        required: true,
      }),
      s(
        'commercial_registration_number',
        'text',
        'رقم السجل التجاري',
        '987654',
        { required: true },
      ),
      s(
        'parent_branch_code',
        'ref',
        'رمز الفرع الأعلى (موجود مسبقاً)',
        'BR-01',
        { target: 'parent_branch_id', ref: { table: 'branches', key: 'code' } },
      ),
      s('is_head_office', 'bool', 'المقر الرئيسي', 'false'),
      s(
        'sales_channels',
        'list',
        'قنوات البيع مفصولة بفاصلة',
        'dine_in,takeaway',
        { values: CHANNELS },
      ),
      s('latitude', 'number', 'خط العرض', '31.9539'),
      s('longitude', 'number', 'خط الطول', '35.9106'),
    ],
    create: async (dto, ctx) =>
      idOf(await ctx.get(BranchesService).createBranch(dto as CreateBranchDto)),
  }),
  build({
    key: 'restaurant-profile',
    title: 'Restaurant profile (update)',
    title_ar: 'ملف المطعم (تحديث)',
    module: 'organization',
    permission: 'org.restaurant.update',
    permissionScope: 'tenant',
    dto: UpdateRestaurantDto,
    unique: [],
    singleRow: true,
    specs: [
      s('name', 'text', 'اسم المطعم', 'Onset Way Restaurant'),
      s('legal_name', 'text', 'الاسم القانوني', 'Onset Way Ltd'),
      s('email', 'text', 'البريد الإلكتروني', 'info@example.com'),
      s('phone', 'text', 'الهاتف', '+96265550000'),
      s(
        'commercial_registration_number',
        'text',
        'رقم السجل التجاري',
        '987654',
      ),
      s('tax_number', 'text', 'الرقم الضريبي', '123456789'),
      s('country_code', 'text', 'الدولة', 'JO', { upper: true }),
      s('currency_code', 'text', 'العملة', 'JOD', { upper: true }),
      s('timezone', 'text', 'المنطقة الزمنية', 'Asia/Amman'),
      s('menu_languages', 'list', 'لغات المنيو مفصولة بفاصلة', 'ar,en'),
    ],
    create: async (dto, ctx) =>
      idOf(await ctx.get(RestaurantService).updateProfile(dto)),
  }),
  build({
    key: 'users',
    title: 'Users',
    title_ar: 'المستخدمون',
    module: 'security',
    permission: 'sec.user.create',
    permissionScope: 'tenant',
    dto: CreateSecurityUserDto,
    unique: ['username'],
    specs: [
      s(
        'username',
        'text',
        'اسم الدخول (حروف وأرقام ونقطة وشرطة)',
        'ahmad.ali',
        { required: true },
      ),
      s('full_name', 'text', 'الاسم الكامل', 'Ahmad Ali', { required: true }),
      s('email', 'text', 'البريد الإلكتروني (إلزامي)', 'ahmad@example.com', {
        required: true,
        lower: true,
      }),
      s('phone', 'text', 'الهاتف', '0791234567'),
      s('default_branch_code', 'ref', 'رمز الفرع الافتراضي', 'BR-01', {
        target: 'default_branch_id',
        ref: { table: 'branches', key: 'code' },
      }),
    ],
    after: (_row, _ctx, input) => {
      /* a random password is set at creation; the user receives the verification e-mail and uses "forgot password" */
      input.password = PASSWORD_PLACEHOLDER;

      return Promise.resolve();
    },
    create: async (dto, ctx) => {
      const user = dto as CreateSecurityUserDto;

      user.password = `${randomBytes(18).toString('base64url')}Aa1!`;

      return idOf(
        await ctx
          .get(SecurityAccessService)
          .createUser(user, ctx.user.claims.sub),
      );
    },
  }),
  build({
    key: 'employees',
    title: 'Employees',
    title_ar: 'الموظفون',
    module: 'hr',
    permission: 'hr.employee.create',
    permissionScope: 'any',
    dto: CreateEmployeeDto,
    unique: ['national_id'],
    specs: [
      s('full_name', 'text', 'الاسم الكامل', 'Sara Omar', { required: true }),
      s('national_id', 'text', 'الرقم الوطني', '9991234567', {
        required: true,
      }),
      s('hire_date', 'text', 'تاريخ التعيين YYYY-MM-DD', '2026-11-01', {
        required: true,
      }),
      s('branch_code', 'ref', 'رمز الفرع', 'BR-01', {
        required: true,
        target: 'branch_id',
        ref: { table: 'branches', key: 'code' },
      }),
      s('position_title', 'ref', 'المسمى الوظيفي (موجود مسبقاً)', 'Head chef', {
        target: 'position_id',
        ref: { table: 'hr_positions', key: 'title' },
      }),
      s('date_of_birth', 'text', 'تاريخ الميلاد YYYY-MM-DD', '1995-05-17'),
      s('gender', 'text', 'الجنس', 'female'),
      s('nationality', 'text', 'الجنسية', 'Jordanian'),
      s('attendance_method', 'text', 'طريقة الحضور', 'fingerprint', {
        lower: true,
      }),
      s('social_security_enrolled', 'bool', 'مشترك بالضمان', 'true'),
      s('bank_name', 'text', 'البنك', 'Arab Bank'),
      s('bank_iban', 'text', 'الآيبان', 'JO94CBJO0010000000000131000302'),
      s('base_salary', 'number', 'الراتب الأساسي (4 خانات كحد أقصى)', '450'),
      s('currency_code', 'text', 'العملة', 'JOD', { upper: true }),
    ],
    create: async (dto, ctx) =>
      idOf(
        await ctx
          .get(EmployeesService)
          .createEmployee(
            dto as CreateEmployeeDto,
            ctx.user.claims.sub,
            scopeFor(ctx, 'hr.employee.create'),
          ),
      ),
  }),
  build({
    key: 'chart-of-accounts',
    title: 'Chart of accounts (new sub-accounts)',
    title_ar: 'دليل الحسابات (حسابات فرعية جديدة)',
    module: 'accounting',
    permission: 'acc.chart-of-accounts.configure',
    permissionScope: 'any',
    dto: CreateAccountDto,
    unique: ['parent_code', 'name', 'book_branch_code'],
    specs: [
      s('name', 'text', 'اسم الحساب', 'Petty cash - kitchen', {
        required: true,
      }),
      s(
        'normal_balance',
        'enum',
        'طبيعة الرصيد (اختياري، تُورَّث من الأب)',
        'debit',
        { values: ['debit', 'credit'] },
      ),
      s('statement', 'enum', 'القائمة المالية (اختياري)', 'balance_sheet', {
        values: ['balance_sheet', 'income_statement'],
      }),
    ],
    extra: [
      s(
        'parent_code',
        'text',
        'رمز الحساب الأب الموجود (الرمز الجديد يُولَّد تلقائياً)',
        '1101',
        { required: true },
      ),
      s(
        'book_branch_code',
        'text',
        'رمز الفرع صاحب الدفتر (إلزامي إن تكرر رمز الأب في أكثر من دفتر)',
        'BR-01',
      ),
    ],
    after: async (row, ctx, input, errors) => {
      const parentCode = (row.parent_code ?? '').trim();

      if (parentCode === '') {
        errors.push({
          column: 'parent_code',
          message: 'parent_code is required.',
        });

        return;
      }

      const parents = await ctx
        .db('acc_accounts')
        .withSchema('app')
        .where({ code: parentCode })
        .select<{ id: string; book_branch_id: string }[]>(
          'id',
          'book_branch_id',
        );
      const bookCode = (row.book_branch_code ?? '').trim();
      let chosen = parents;

      if (bookCode !== '') {
        const branch =
          (await lookup(ctx, 'branches', 'code')).get(bookCode.toLowerCase()) ??
          [];

        if (branch.length !== 1) {
          errors.push({
            column: 'book_branch_code',
            message: `Branch '${bookCode}' was not found.`,
          });

          return;
        }

        chosen = parents.filter((p) => p.book_branch_id === branch[0]);
      }

      if (chosen.length === 0)
        errors.push({
          column: 'parent_code',
          message: `Parent account '${parentCode}' was not found.`,
        });
      else if (chosen.length > 1)
        errors.push({
          column: 'book_branch_code',
          message: `Parent code '${parentCode}' exists in several books: fill book_branch_code.`,
        });
      else input.parent_account_id = chosen[0].id;
    },
    create: async (dto, ctx) =>
      idOf(
        await ctx
          .get(AccountsService)
          .createAccount(dto as CreateAccountDto, ctx.user),
      ),
  }),
  build({
    key: 'recipes',
    title: 'Recipes (draft, with ingredients)',
    title_ar: 'الوصفات (مسودة مع المكونات)',
    module: 'recipes',
    permission: 'rcp.recipe.create',
    permissionScope: 'tenant',
    dto: CreateRecipeDto,
    unique: ['recipe_type', 'name'],
    specs: [
      s(
        'recipe_type',
        'enum',
        'النوع: menu (وصفة صنف منيو) | prep (تحضير)',
        'menu',
        { required: true, values: ['menu', 'prep'] },
      ),
      s('name', 'text', 'اسم الوصفة', 'Classic burger', { required: true }),
      s('menu_item_sku', 'ref', 'SKU صنف المنيو (لوصفات menu)', 'BRG-001', {
        target: 'menu_item_id',
        ref: { table: 'mnu_items', key: 'sku' },
      }),
      s(
        'output_item_sku',
        'ref',
        'SKU صنف المخزون الناتج (لوصفات prep)',
        'SAUCE-01',
        { target: 'output_item_id', ref: { table: 'inv_items', key: 'sku' } },
      ),
      s('yield_qty', 'number', 'كمية الناتج', '1', { required: true }),
      s('yield_uom_code', 'ref', 'رمز وحدة الناتج', 'PCS', {
        required: true,
        target: 'yield_uom_id',
        ref: { table: 'uom_units', key: 'code' },
      }),
      s('expected_yield_pct', 'number', 'نسبة الناتج المتوقعة', '95'),
      s('total_input_qty', 'number', 'إجمالي المدخلات', '1.2'),
      s('total_output_qty', 'number', 'إجمالي المخرجات', '1'),
      s('portion_size', 'number', 'حجم الحصة', '1'),
      s('portion_uom_code', 'ref', 'وحدة الحصة', 'PCS', {
        target: 'portion_uom_id',
        ref: { table: 'uom_units', key: 'code' },
      }),
      s('portion_tolerance_pct', 'number', 'تسامح الحصة %', '5'),
      s('notes', 'text', 'ملاحظات', ''),
    ],
    extra: [
      s(
        'ingredients',
        'text',
        'المكونات: SKU:الكمية:الوحدة[:نسبة الفاقد] مفصولة بفاصلة منقوطة',
        'TOM-001:0.05:KG;ONI-001:0.02:KG:5',
      ),
    ],
    after: async (row, ctx, input, errors) => {
      const raw = (row.ingredients ?? '').trim();

      if (raw !== '')
        input.ingredients = await readIngredients(raw, ctx, errors);

      /* Q2: optional name_<language> columns (the export writes them) */
      const translated: Record<string, string> = {};

      for (const [header, value] of Object.entries(row)) {
        const match = /^name_([a-z]{2})$/.exec(header);

        if (match && value.trim() !== '') translated[match[1]] = value.trim();
      }

      if (Object.keys(translated).length > 0) input.names = translated;

      const type = input.recipe_type;

      if (type === 'menu' && input.menu_item_id === undefined) {
        errors.push({
          column: 'menu_item_sku',
          message: 'A menu recipe needs menu_item_sku.',
        });
      }

      if (type === 'prep' && input.output_item_id === undefined) {
        errors.push({
          column: 'output_item_sku',
          message: 'A prep recipe needs output_item_sku.',
        });
      }
    },
    create: async (dto, ctx) =>
      idOf(
        await ctx
          .get(RecipeBookService)
          .create(dto as CreateRecipeDto, ctx.user.claims.sub),
      ),
  }),
];

/* keep the column list helper visible for the coverage report */
export const N3_IMPORTER_KEYS: readonly string[] = N3_IMPORTERS.map(
  (i) => i.key,
);
