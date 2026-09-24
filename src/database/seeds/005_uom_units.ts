import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface CategoryRow {
  id: string;
  code: string;
}

interface UnitRow {
  id: string;
  category_id: string;
  code: string;
}

interface SystemUnitSeed {
  category_code: string;
  code: string;
  name: string;
  symbol: string;
  factor_to_category_base: number;
}

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    /*
     * =====================================================
     * 1. LOAD REQUIRED SYSTEM CATEGORIES
     * =====================================================
     */
    const categories = await trx<CategoryRow>('uom_categories')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', ['WEIGHT', 'VOLUME', 'COUNT']);

    const categoryIds = new Map(
      categories.map((category) => [category.code, category.id]),
    );

    const weightCategoryId = categoryIds.get('WEIGHT');
    const volumeCategoryId = categoryIds.get('VOLUME');
    const countCategoryId = categoryIds.get('COUNT');

    if (!weightCategoryId) {
      throw new Error('WEIGHT UOM category was not found');
    }

    if (!volumeCategoryId) {
      throw new Error('VOLUME UOM category was not found');
    }

    if (!countCategoryId) {
      throw new Error('COUNT UOM category was not found');
    }

    /*
     * =====================================================
     * 2. SYSTEM UNIT CATALOG
     * =====================================================
     *
     * Required by FR-UOM-002:
     *
     * Weight:
     * kg = 1
     * g  = 0.001
     * mg = 0.000001
     *
     * Volume:
     * L  = 1
     * ml = 0.001
     *
     * Count:
     * piece = 1
     * dozen = 12
     */
    const units: SystemUnitSeed[] = [
      {
        category_code: 'WEIGHT',
        code: 'KG',
        name: 'Kilogram',
        symbol: 'kg',
        factor_to_category_base: 1,
      },
      {
        category_code: 'WEIGHT',
        code: 'G',
        name: 'Gram',
        symbol: 'g',
        factor_to_category_base: 0.001,
      },
      {
        category_code: 'WEIGHT',
        code: 'MG',
        name: 'Milligram',
        symbol: 'mg',
        factor_to_category_base: 0.000001,
      },

      {
        category_code: 'VOLUME',
        code: 'L',
        name: 'Liter',
        symbol: 'L',
        factor_to_category_base: 1,
      },
      {
        category_code: 'VOLUME',
        code: 'ML',
        name: 'Milliliter',
        symbol: 'ml',
        factor_to_category_base: 0.001,
      },

      {
        category_code: 'COUNT',
        code: 'PIECE',
        name: 'Piece',
        symbol: 'pc',
        factor_to_category_base: 1,
      },
      {
        category_code: 'COUNT',
        code: 'DOZEN',
        name: 'Dozen',
        symbol: 'doz',
        factor_to_category_base: 12,
      },
    ];

    /*
     * =====================================================
     * 3. INSERT / UPDATE SYSTEM UNITS
     * =====================================================
     */
    for (const unit of units) {
      const categoryId = categoryIds.get(unit.category_code);

      if (!categoryId) {
        throw new Error(`UOM category was not found: ${unit.category_code}`);
      }

      await trx('uom_units')
        .withSchema(APP_SCHEMA)
        .insert({
          category_id: categoryId,

          code: unit.code,
          name: unit.name,
          symbol: unit.symbol,

          factor_to_category_base: unit.factor_to_category_base,

          is_system_defined: true,
          is_active: true,
        })
        .onConflict(['category_id', 'code'])
        .merge({
          name: unit.name,
          symbol: unit.symbol,

          factor_to_category_base: unit.factor_to_category_base,

          is_system_defined: true,
          is_active: true,

          updated_at: trx.fn.now(),
        });
    }

    /*
     * =====================================================
     * 4. LOAD CANONICAL BASE UNITS
     * =====================================================
     */
    const baseUnits = await trx<UnitRow>('uom_units')
      .withSchema(APP_SCHEMA)
      .select('id', 'category_id', 'code')
      .whereIn('code', ['KG', 'L', 'PIECE']);

    const kg = baseUnits.find(
      (unit) => unit.category_id === weightCategoryId && unit.code === 'KG',
    );

    const liter = baseUnits.find(
      (unit) => unit.category_id === volumeCategoryId && unit.code === 'L',
    );

    const piece = baseUnits.find(
      (unit) => unit.category_id === countCategoryId && unit.code === 'PIECE',
    );

    if (!kg) {
      throw new Error('KG canonical unit was not found');
    }

    if (!liter) {
      throw new Error('L canonical unit was not found');
    }

    if (!piece) {
      throw new Error('PIECE canonical unit was not found');
    }

    /*
     * =====================================================
     * 5. SET CANONICAL BASE UNIT FOR EACH CATEGORY
     * =====================================================
     */
    await trx('uom_categories')
      .withSchema(APP_SCHEMA)
      .where({
        id: weightCategoryId,
      })
      .update({
        canonical_base_unit_id: kg.id,
        updated_at: trx.fn.now(),
      });

    await trx('uom_categories')
      .withSchema(APP_SCHEMA)
      .where({
        id: volumeCategoryId,
      })
      .update({
        canonical_base_unit_id: liter.id,
        updated_at: trx.fn.now(),
      });

    await trx('uom_categories')
      .withSchema(APP_SCHEMA)
      .where({
        id: countCategoryId,
      })
      .update({
        canonical_base_unit_id: piece.id,
        updated_at: trx.fn.now(),
      });
  });
}
