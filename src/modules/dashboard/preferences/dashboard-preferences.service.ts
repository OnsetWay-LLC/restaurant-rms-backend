import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

export interface DashboardPreferences {
  hidden: string[];
  order: string[];
  pinned: string[];
  updated_at: string | null;
}

const MAX_ITEMS = 50;
const MAX_PINNED = 6;
const MAX_KEY = 80;
const KEY = /^[a-z0-9][a-z0-9._-]*$/i;

/* the 8 boxes of the dashboard (GET /dashboard/widgets/:key) */
export const WIDGET_KEYS = [
  'ops-now',
  'bookings-today',
  'kitchen',
  'inventory',
  'purchasing',
  'finance',
  'staff',
  'customers',
] as const;

type Field = 'hidden' | 'order' | 'pinned';

@Injectable()
export class DashboardPreferencesService {
  constructor(private readonly databaseService: DatabaseService) {}

  async get(userId: string): Promise<DashboardPreferences> {
    const row = await this.databaseService
      .getConnection()('dashboard_preferences')
      .withSchema('app')
      .where({ user_id: userId })
      .first<
        | {
            hidden: string[];
            order: string[];
            pinned: string[];
            updated_at: Date;
          }
        | undefined
      >();

    if (!row) return { hidden: [], order: [], pinned: [], updated_at: null };

    return {
      hidden: row.hidden,
      order: row.order,
      pinned: row.pinned,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  async put(userId: string, body: unknown): Promise<DashboardPreferences> {
    const errors: Record<string, string> = {};

    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw this.invalid({ body: 'must_be_object' });
    }

    const input = body as Record<string, unknown>;
    const read = (field: Field): string[] => {
      const value = input[field];

      if (value === undefined || value === null) return [];

      if (!Array.isArray(value)) {
        errors[field] = 'must_be_array';

        return [];
      }

      if (value.length > MAX_ITEMS) {
        errors[field] = 'too_many';

        return [];
      }

      const out: string[] = [];

      for (const item of value) {
        if (
          typeof item !== 'string' ||
          item.length === 0 ||
          item.length > MAX_KEY ||
          !KEY.test(item)
        ) {
          errors[field] = 'invalid_key';

          return [];
        }

        if (!out.includes(item)) out.push(item);
      }

      return out;
    };

    const known = new Set<string>(WIDGET_KEYS);
    const hidden = read('hidden').filter((key) => known.has(key));
    const order = read('order').filter((key) => known.has(key));
    const pinned = read('pinned');

    if (!errors.pinned && pinned.length > MAX_PINNED) {
      errors.pinned = 'too_many';
    }

    if (Object.keys(errors).length > 0) throw this.invalid(errors);

    const [row] = await this.databaseService
      .getConnection()('dashboard_preferences')
      .withSchema('app')
      .insert({
        user_id: userId,
        hidden: JSON.stringify(hidden),
        order: JSON.stringify(order),
        pinned: JSON.stringify(pinned),
        updated_at: new Date(),
      })
      .onConflict('user_id')
      .merge()
      .returning<{ updated_at: Date }[]>('updated_at');

    return {
      hidden,
      order,
      pinned,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  private invalid(
    errors: Record<string, string>,
  ): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'VALIDATION_ERROR',
      message: 'The dashboard preferences are not valid.',
      errors,
    });
  }
}
