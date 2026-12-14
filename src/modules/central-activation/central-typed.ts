/*
 * Knex returns `any` for rows; this gives them a type in one place so the
 * strict lint rules (no-unsafe-*) stay satisfied.
 */
export async function typed<T>(query: PromiseLike<unknown>): Promise<T> {
  const result: unknown = await query;

  return result as T;
}
