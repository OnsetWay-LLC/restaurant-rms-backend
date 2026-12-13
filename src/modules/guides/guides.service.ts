import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

export interface GuidesState {
  seen_tours: Record<string, number>;
  checklists: Record<string, { folded?: boolean; hidden?: boolean }>;
  auto_started_at: string | null;
  updated_at: string | null;
}

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_ID = 80;
const MAX_TOURS = 500;
const MAX_CHECKLISTS = 50;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

@Injectable()
export class GuidesService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private invalid(errors: Record<string, string>) {
    return new UnprocessableEntityException({
      code: 'GUIDES_INVALID',
      message: 'The guide progress is not valid.',
      errors,
    });
  }

  /* a new user gets {} (never 404) */
  async get(userId: string): Promise<Partial<GuidesState>> {
    const row = await this.db()('user_guides')
      .withSchema('app')
      .where({ user_id: userId })
      .first<
        | {
            seen_tours: Record<string, number>;
            checklists: GuidesState['checklists'];
            auto_started_at: Date | null;
            updated_at: Date;
          }
        | undefined
      >();

    if (!row) return {};

    return {
      seen_tours: row.seen_tours,
      checklists: row.checklists,
      auto_started_at: row.auto_started_at
        ? new Date(row.auto_started_at).toISOString()
        : null,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  /* partial merge: only the keys that were sent change */
  async put(userId: string, body: unknown): Promise<Partial<GuidesState>> {
    if (!isObject(body)) throw this.invalid({ body: 'must_be_object' });

    const errors: Record<string, string> = {};
    const tours: Record<string, number> = {};
    const lists: GuidesState['checklists'] = {};
    let autoStarted: Date | null | undefined;

    if (body.seen_tours !== undefined) {
      if (!isObject(body.seen_tours)) errors.seen_tours = 'must_be_object';
      else
        for (const [id, v] of Object.entries(body.seen_tours)) {
          if (!ID.test(id) || id.length > MAX_ID)
            errors[`seen_tours.${id.slice(0, 40)}`] = 'bad_id';
          else if (!Number.isInteger(v) || (v as number) < 0)
            errors[`seen_tours.${id}`] = 'must_be_integer';
          else tours[id] = v as number;
        }
    }

    if (body.checklists !== undefined) {
      if (!isObject(body.checklists)) errors.checklists = 'must_be_object';
      else
        for (const [id, v] of Object.entries(body.checklists)) {
          if (!ID.test(id) || id.length > MAX_ID) {
            errors[`checklists.${id.slice(0, 40)}`] = 'bad_id';
          } else if (
            !isObject(v) ||
            (v.folded !== undefined && typeof v.folded !== 'boolean') ||
            (v.hidden !== undefined && typeof v.hidden !== 'boolean')
          ) {
            errors[`checklists.${id}`] = 'bad_value';
          } else {
            lists[id] = {
              ...(v.folded !== undefined ? { folded: v.folded } : {}),
              ...(v.hidden !== undefined ? { hidden: v.hidden } : {}),
            };
          }
        }
    }

    if (body.auto_started_at !== undefined) {
      const d =
        body.auto_started_at === null
          ? null
          : new Date(
              typeof body.auto_started_at === 'string' ||
                typeof body.auto_started_at === 'number'
                ? body.auto_started_at
                : NaN,
            );

      if (d !== null && Number.isNaN(d.getTime()))
        errors.auto_started_at = 'bad_date';
      else autoStarted = d;
    }

    if (Object.keys(errors).length > 0) throw this.invalid(errors);

    const current = await this.get(userId);
    const seen = { ...(current.seen_tours ?? {}), ...tours };
    const checklists: GuidesState['checklists'] = {
      ...(current.checklists ?? {}),
    };

    for (const [id, v] of Object.entries(lists)) {
      checklists[id] = { ...(checklists[id] ?? {}), ...v };
    }

    if (Object.keys(seen).length > MAX_TOURS)
      throw this.invalid({ seen_tours: 'too_many' });

    if (Object.keys(checklists).length > MAX_CHECKLISTS)
      throw this.invalid({ checklists: 'too_many' });

    const auto =
      autoStarted !== undefined
        ? autoStarted
        : current.auto_started_at
          ? new Date(current.auto_started_at)
          : null;

    await this.db().raw(
      `INSERT INTO app.user_guides (user_id, seen_tours, checklists, auto_started_at, updated_at)
         VALUES (?, ?::jsonb, ?::jsonb, ?, now())
         ON CONFLICT (user_id) DO UPDATE SET
           seen_tours = EXCLUDED.seen_tours,
           checklists = EXCLUDED.checklists,
           auto_started_at = EXCLUDED.auto_started_at,
           updated_at = now()`,
      [userId, JSON.stringify(seen), JSON.stringify(checklists), auto],
    );

    return this.get(userId);
  }
}
