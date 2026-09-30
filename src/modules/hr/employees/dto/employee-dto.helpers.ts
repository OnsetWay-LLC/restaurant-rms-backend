import type { TransformFnParams } from 'class-transformer';

/*
 * IBAN: remove spaces and upper-case before validation.
 */
export function normalizeIban({ value }: TransformFnParams): unknown {
  const raw: unknown = value;

  return typeof raw === 'string' ? raw.replace(/\s+/g, '').toUpperCase() : raw;
}
