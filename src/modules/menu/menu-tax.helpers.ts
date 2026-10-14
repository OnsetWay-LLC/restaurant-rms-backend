/*
 * TAX T-1b — the tax group of a category: its own, or the nearest
 * parent's (decision 2026-10-13: item → category).
 */
export function categoryTaxGroup(
  categories: {
    id: string;
    parent_category_id: string | null;
    tax_group_code: string | null;
  }[],
  categoryId: string | null,
): string | null {
  const byId = new Map(categories.map((category) => [category.id, category]));
  let current = categoryId ? byId.get(categoryId) : undefined;

  for (let depth = 0; current && depth < 10; depth += 1) {
    if (current.tax_group_code) return current.tax_group_code;
    current = current.parent_category_id
      ? byId.get(current.parent_category_id)
      : undefined;
  }

  return null;
}
