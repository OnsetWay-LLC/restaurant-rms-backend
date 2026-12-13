import { BUILDER_LIBRARY } from './menu-builder-library';
import type { LibraryGroup, LibraryIngredient } from './menu-builder-library';

/*
 * E2-E4: "build your order" templates. Pure functions (no database):
 * - builderTemplate(kind, setup): the template of one dish type from the fixed
 *   library + the owner's setup (digital.builders[kind]) - same rules as the
 *   frontend `builderGroupDtos`.
 * - checkBuilderPicks / builderExtra: the check and the price of a line's picks
 *   against that template.
 * Prices are text with 4 decimals; sums are done in ten-thousandths (bigint).
 */
export interface BuilderSetup {
  offered?: string[];
  prices?: Record<string, string>;
  limits?: Record<string, { min: number; max: number }>;
}

export interface BuilderOption {
  id: string;
  name: string;
  names: Record<string, string>;
  price_delta: string;
  is_default: boolean;
  sort_order: number;
  layer_art: string | null;
  layer_count: number | null;
}

export interface BuilderGroup {
  id: string;
  name: string;
  names: Record<string, string>;
  min_select: number;
  max_select: number;
  is_required: boolean;
  display_order: number;
  options: BuilderOption[];
}

export interface BuilderTemplate {
  kind: string;
  groups: BuilderGroup[];
}

export interface BuilderPick {
  group_id: string;
  option_id: string;
}

export interface BuilderIssue {
  code: string;
  [key: string]: unknown;
}

const MAX_LIMIT = 50;

export function isBuilderKind(kind: unknown): kind is string {
  return typeof kind === 'string' && BUILDER_LIBRARY.kinds.includes(kind);
}

function money4(text: string): bigint {
  const [whole, frac = ''] = text.split('.');

  return (
    BigInt(whole || '0') * 10000n + BigInt(frac.padEnd(4, '0').slice(0, 4))
  );
}

export function formatMoney4(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 10000n;
  const frac = String(abs % 10000n).padStart(4, '0');

  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

function cleanPrice(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{1,4}(\.\d{0,4})?$/.test(value)) {
    return null;
  }

  return formatMoney4(money4(value));
}

function validLimit(value: unknown): { min: number; max: number } | null {
  if (typeof value !== 'object' || value === null) return null;

  const { min, max } = value as Record<string, unknown>;

  if (
    !Number.isInteger(min) ||
    !Number.isInteger(max) ||
    (min as number) < 0 ||
    (max as number) < (min as number) ||
    (max as number) > MAX_LIMIT
  ) {
    return null;
  }

  return { min: min as number, max: max as number };
}

const byKind = new Map<string, LibraryIngredient[]>();

for (const ingredient of BUILDER_LIBRARY.ingredients) {
  const list = byKind.get(ingredient.kind) ?? [];

  list.push(ingredient);
  byKind.set(ingredient.kind, list);
}

export function builderTemplate(
  kind: string,
  setup: BuilderSetup,
): BuilderTemplate {
  const offered = new Set(
    Array.isArray(setup.offered)
      ? setup.offered.filter((key) => typeof key === 'string')
      : [],
  );
  const all = byKind.get(kind) ?? [];
  const groups: BuilderGroup[] = [];

  for (const lib of BUILDER_LIBRARY.groups[kind] ?? ([] as LibraryGroup[])) {
    const inGroup = all.filter((i) => i.group === lib.id);
    let chosen = inGroup.filter((i) => offered.has(i.key));
    const required = lib.min > 0;

    if (chosen.length === 0) {
      /* an empty optional group disappears; a required one takes its first library ingredient */
      if (!required || inGroup.length === 0) continue;

      chosen = [inGroup[0]];
    }

    const count = Math.max(chosen.length, required ? 1 : 0);
    const limit = validLimit(setup.limits?.[lib.id]);
    const max = Math.max(
      Math.min(limit?.max ?? lib.max, count),
      count > 0 ? 1 : 0,
    );
    const min = Math.min(
      Math.max(limit?.min ?? lib.min, required ? 1 : 0),
      max,
    );
    let defaults = chosen.filter((i) => i.is_default).slice(0, max);

    if (required && defaults.length === 0) {
      defaults = chosen.slice(0, Math.max(min, 1));
    }

    const defaultKeys = new Set(defaults.map((i) => i.key));

    groups.push({
      id: lib.wire_id,
      name: lib.names.en ?? lib.id,
      names: lib.names,
      min_select: min,
      max_select: max,
      is_required: min > 0,
      display_order: lib.display_order,
      options: chosen.map((i, index) => ({
        id: i.key,
        name: i.names.en ?? i.key,
        names: i.names,
        price_delta:
          cleanPrice(setup.prices?.[i.key]) ?? formatMoney4(money4(i.price)),
        is_default: defaultKeys.has(i.key),
        sort_order: index,
        layer_art: i.layer_art,
        layer_count: i.layer_count,
      })),
    });
  }

  return { kind, groups };
}

/* the setup of one kind inside the PUBLISHED digital settings (null = the kind is not offered) */
export function builderSetupOf(
  digital: Record<string, unknown> | undefined,
  kind: string,
): BuilderSetup | null {
  const builders = digital?.builders;

  if (typeof builders !== 'object' || builders === null) return null;

  const entry = (builders as Record<string, unknown>)[kind];

  if (typeof entry !== 'object' || entry === null) return null;

  return entry;
}

/* the feature is on in a branch: builder == true and (builder_branches empty or has the branch) */
export function builderEnabledAt(
  digital: Record<string, unknown> | undefined,
  branchId: string,
): boolean {
  if (digital?.builder !== true) return false;

  const branches = digital.builder_branches;

  return (
    branches === null ||
    branches === undefined ||
    (Array.isArray(branches) && branches.includes(branchId))
  );
}

/* E4: every problem of the picks of one line (all at once) */
export function checkBuilderPicks(
  template: BuilderTemplate,
  picks: unknown,
): BuilderIssue[] {
  if (!Array.isArray(picks)) return [{ code: 'invalid_shape' }];

  const issues: BuilderIssue[] = [];
  const counts = new Map<string, number>();

  for (const raw of picks as unknown[]) {
    const pick = raw as Partial<BuilderPick> | null;

    if (
      typeof pick !== 'object' ||
      pick === null ||
      typeof pick.group_id !== 'string' ||
      typeof pick.option_id !== 'string'
    ) {
      return [{ code: 'invalid_shape' }];
    }

    const group = template.groups.find((g) => g.id === pick.group_id);

    if (!group) {
      issues.push({ code: 'unknown_group', group_id: pick.group_id });
      continue;
    }

    if (!group.options.some((o) => o.id === pick.option_id)) {
      issues.push({
        code: 'unknown_option',
        group_id: pick.group_id,
        option_id: pick.option_id,
      });
      continue;
    }

    counts.set(group.id, (counts.get(group.id) ?? 0) + 1);
  }

  for (const group of template.groups) {
    const n = counts.get(group.id) ?? 0;

    if (n < group.min_select) {
      issues.push({
        code: 'too_few',
        group_id: group.id,
        min: group.min_select,
      });
    } else if (group.max_select > 0 && n > group.max_select) {
      issues.push({
        code: 'too_many',
        group_id: group.id,
        max: group.max_select,
      });
    }
  }

  return issues;
}

/* E4: what the picks add to the price of ONE unit, from the template (4 decimals) */
export function builderExtra(
  template: BuilderTemplate,
  picks: BuilderPick[],
): string {
  let sum = 0n;

  for (const pick of picks) {
    const option = template.groups
      .find((g) => g.id === pick.group_id)
      ?.options.find((o) => o.id === pick.option_id);

    if (option) sum += money4(option.price_delta);
  }

  return formatMoney4(sum);
}

/* the picks as stored on the line: with the display names and prices of that moment */
export function builderSnapshot(
  template: BuilderTemplate,
  picks: BuilderPick[],
) {
  return {
    kind: template.kind,
    picks: picks.map((pick) => {
      const group = template.groups.find((g) => g.id === pick.group_id);
      const option = group?.options.find((o) => o.id === pick.option_id);

      return {
        group_id: pick.group_id,
        option_id: pick.option_id,
        group_name: group?.names.ar ?? group?.name ?? null,
        option_name: option?.names.ar ?? option?.name ?? null,
        group_names: group?.names ?? {},
        option_names: option?.names ?? {},
        price_delta: option?.price_delta ?? '0.0000',
      };
    }),
  };
}
