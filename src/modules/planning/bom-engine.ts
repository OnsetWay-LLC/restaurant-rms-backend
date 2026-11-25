import Decimal from 'decimal.js';

/*
 * Pure planning math (no database): multi-level BOM explosion over frozen
 * recipe snapshots (BR-PPL-04) and the purchase quantity constraints
 * (BR-PPL-07). Kept free of Nest / knex so it can be tested alone.
 */
export const MAX_BOM_LEVELS = 5;

export interface SnapshotIngredient {
  item_id: string;
  item_name: string;
  base_qty: string;
  is_optional: boolean;
}

export interface RecipeSnapshotPayload {
  recipe_id: string;
  name: string;
  recipe_type: 'menu' | 'prep';
  branch_id: string | null;
  version_id: string;
  version_no: number;
  output_item_id: string | null;
  yield_qty: string;
  yield_uom_id: string;
  /* prep recipes: the yield in the base unit of the output item */
  output_base_qty: string | null;
  ingredients: SnapshotIngredient[];
}

export interface BomDemand {
  recipe_id: string;
  date: string;
  qty: string;
}

export interface RequirementRow {
  item_id: string;
  kind: 'raw' | 'intermediate';
  level: number;
  gross_qty: Decimal;
  stock_qty: Decimal;
  incoming_qty: Decimal;
  net_qty: Decimal;
  needed_date: string;
}

export class BomError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Accumulator {
  kind: 'raw' | 'intermediate';
  level: number;
  gross: Decimal;
  covered: Decimal;
  date: string;
}

export function explodeBom(
  demands: BomDemand[],
  snapshots: Map<string, RecipeSnapshotPayload>,
  stock: Map<string, Decimal>,
  incoming: Map<string, Decimal>,
): RequirementRow[] {
  const producerByItem = new Map<string, string>();

  for (const [recipeId, snap] of snapshots) {
    if (snap.recipe_type === 'prep' && snap.output_item_id) {
      producerByItem.set(snap.output_item_id, recipeId);
    }
  }

  const remaining = new Map<string, Decimal>();

  for (const [itemId, value] of stock) {
    remaining.set(itemId, Decimal.max(value, 0));
  }

  const acc = new Map<string, Accumulator>();

  const addItem = (
    itemId: string,
    amount: Decimal,
    date: string,
    level: number,
    trail: string[],
  ): void => {
    if (level > MAX_BOM_LEVELS) {
      throw new BomError(
        'BOM_TOO_DEEP',
        `Recipes can be nested ${MAX_BOM_LEVELS} levels at most.`,
      );
    }

    const producerId = producerByItem.get(itemId);
    const existing = acc.get(itemId);
    const row: Accumulator = existing ?? {
      kind: producerId ? 'intermediate' : 'raw',
      level,
      gross: new Decimal(0),
      covered: new Decimal(0),
      date,
    };

    row.gross = row.gross.plus(amount);
    row.level = Math.max(row.level, level);
    if (date < row.date) row.date = date;
    acc.set(itemId, row);

    if (!producerId) return;

    /* an intermediate: stock first, the rest is produced from its recipe */
    const avail = remaining.get(itemId) ?? new Decimal(0);
    const covered = Decimal.min(avail, amount);

    remaining.set(itemId, avail.minus(covered));
    row.covered = row.covered.plus(covered);

    const toProduce = amount.minus(covered);

    if (toProduce.lte(0)) return;

    const snap = snapshots.get(producerId);

    if (
      !snap ||
      !snap.output_base_qty ||
      new Decimal(snap.output_base_qty).lte(0)
    )
      return;

    if (trail.includes(producerId)) {
      throw new BomError('BOM_CYCLE', 'A recipe loop was found.');
    }

    const runsYield = toProduce.div(snap.output_base_qty).mul(snap.yield_qty);

    expandRecipe(snap, runsYield, date, level, [...trail, producerId]);
  };

  const expandRecipe = (
    snap: RecipeSnapshotPayload,
    yieldQty: Decimal,
    date: string,
    level: number,
    trail: string[],
  ): void => {
    const yieldBase = new Decimal(snap.yield_qty);

    if (yieldBase.lte(0)) return;

    const factor = yieldQty.div(yieldBase);

    for (const ing of snap.ingredients) {
      if (ing.is_optional) continue;

      addItem(
        ing.item_id,
        new Decimal(ing.base_qty).mul(factor),
        date,
        level + 1,
        trail,
      );
    }
  };

  for (const demand of demands) {
    const snap = snapshots.get(demand.recipe_id);

    if (!snap) {
      throw new BomError(
        'SNAPSHOT_MISSING',
        'A plan recipe has no frozen snapshot.',
      );
    }

    const amount = new Decimal(demand.qty);

    if (amount.lte(0)) continue;

    expandRecipe(snap, amount, demand.date, 0, [demand.recipe_id]);
  }

  const rows: RequirementRow[] = [];

  for (const [itemId, row] of acc) {
    if (row.kind === 'intermediate') {
      rows.push({
        item_id: itemId,
        kind: 'intermediate',
        level: row.level,
        gross_qty: row.gross,
        stock_qty: row.covered,
        incoming_qty: new Decimal(0),
        net_qty: Decimal.max(row.gross.minus(row.covered), 0),
        needed_date: row.date,
      });
    } else {
      const onHand = Decimal.max(stock.get(itemId) ?? 0, 0);
      const coming = incoming.get(itemId) ?? new Decimal(0);

      rows.push({
        item_id: itemId,
        kind: 'raw',
        level: row.level,
        gross_qty: row.gross,
        stock_qty: onHand,
        incoming_qty: coming,
        net_qty: Decimal.max(row.gross.minus(onHand).minus(coming), 0),
        needed_date: row.date,
      });
    }
  }

  return rows;
}

export interface PurchaseConstraintInput {
  shortage: Decimal;
  batch_size: Decimal | null;
  min_order_qty: Decimal | null;
  shelf_life_days: number | null;
  daily_need: Decimal;
}

export interface PurchaseConstraintResult {
  qty: Decimal;
  flags: string[];
}

/*
 * BR-PPL-07: round up to a multiple of the standard batch, then raise to the
 * minimum order quantity, but never beyond what shelf life lets us consume
 * (never below the real shortage either).
 */
export function applyPurchaseConstraints(
  input: PurchaseConstraintInput,
): PurchaseConstraintResult {
  const flags: string[] = [];
  let value = input.shortage;
  const batch =
    input.batch_size && input.batch_size.gt(0) ? input.batch_size : null;

  if (batch) {
    value = value.div(batch).ceil().mul(batch);
    if (!value.eq(input.shortage)) flags.push('BATCH_ROUNDED');
  }

  if (input.min_order_qty && value.lt(input.min_order_qty)) {
    value = input.min_order_qty;
    flags.push('MOQ_APPLIED');
  }

  if (input.shelf_life_days && input.daily_need.gt(0)) {
    const cap = input.daily_need.mul(input.shelf_life_days);

    if (value.gt(cap)) {
      let capped = batch ? cap.div(batch).floor().mul(batch) : cap;

      capped = Decimal.max(capped, input.shortage);

      if (capped.lt(value)) {
        value = capped;
        flags.push('SHELF_LIFE_CAPPED');
      }

      if (input.min_order_qty && value.lt(input.min_order_qty)) {
        value = input.min_order_qty;
        flags.push('MOQ_EXCEEDS_SHELF_LIFE');
      }
    }
  }

  return { qty: value, flags };
}

export type SensoryKey =
  'taste' | 'texture' | 'appearance' | 'aroma' | 'consistency';

export function sensoryOverall(scores: Record<SensoryKey, number>): Decimal {
  const keys: SensoryKey[] = [
    'taste',
    'texture',
    'appearance',
    'aroma',
    'consistency',
  ];
  let total = new Decimal(0);

  for (const key of keys) total = total.plus(scores[key]);

  return total.div(keys.length).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}
