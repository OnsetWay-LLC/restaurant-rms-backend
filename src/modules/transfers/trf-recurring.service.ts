import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';
import { fetchRestaurantToday } from '../inventory/batches/batch-status';

import type {
  CreateRecurringDto,
  UpdateRecurringDto,
} from './dto/trf-wave.dto';
import { TrfSettingsService } from './trf-settings.service';
import { TransfersService } from './transfers.service';
import type {
  RecurringFrequency,
  RecurringRunResult,
  RecurringTransfer,
} from './trf-wave.types';

const APP_SCHEMA = 'app';

/*
 * The generator acts for the person who created the schedule; the
 * source / target branch checks already ran when the template was made
 * and the supply link is checked again by createTransfer.
 */
const SYSTEM_SCOPE: DataScope = {
  all_branches: true,
  branch_ids: [],
  excluded_branch_ids: [],
};

function parseDate(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/*
 * The run after `from` (YYYY-MM-DD). Weekly keeps the weekday of `from`;
 * monthly keeps day_of_month (1..28, so every month has the day).
 */
export function nextRunAfter(
  from: string,
  frequency: RecurringFrequency,
  dayOfMonth: number | null,
): string {
  const date = parseDate(from);

  if (frequency === 'daily') {
    date.setUTCDate(date.getUTCDate() + 1);
  } else if (frequency === 'weekly') {
    date.setUTCDate(date.getUTCDate() + 7);
  } else {
    const day = dayOfMonth ?? Math.min(date.getUTCDate(), 28);

    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + 1);
    date.setUTCDate(day);
  }

  return formatDate(date);
}

/*
 * First run: the start date, moved forward to the wanted weekday /
 * day of month.
 */
export function firstRunOn(
  start: string,
  frequency: RecurringFrequency,
  weekday: number | null,
  dayOfMonth: number | null,
): string {
  const date = parseDate(start);

  if (frequency === 'weekly' && weekday !== null) {
    while (date.getUTCDay() !== weekday) {
      date.setUTCDate(date.getUTCDate() + 1);
    }
  }

  if (frequency === 'monthly' && dayOfMonth !== null) {
    if (date.getUTCDate() > dayOfMonth) {
      date.setUTCDate(1);
      date.setUTCMonth(date.getUTCMonth() + 1);
    }

    date.setUTCDate(dayOfMonth);
  }

  return formatDate(date);
}

/*
 * FR-TRF-025 — recurring transfers. Each run creates an ordinary draft
 * from the template (and submits it when auto_submit is on), so it goes
 * through the same availability check and approval chain as a manual
 * request. A failure (no stock, template removed...) is written on the
 * schedule and does not stop the others.
 */
@Injectable()
export class TrfRecurringService {
  private readonly logger = new Logger(TrfRecurringService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: TrfSettingsService,
    private readonly transfers: TransfersService,
  ) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  private baseQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${APP_SCHEMA}.trf_recurring as r`)
      .join(`${APP_SCHEMA}.trf_templates as t`, 't.id', 'r.template_id')
      .whereNull('r.deleted_at')
      .select(
        'r.id',
        'r.name',
        'r.template_id',
        't.name as template_name',
        'r.frequency',
        'r.weekday',
        'r.day_of_month',
        this.knex.raw('r.next_run_on::text AS next_run_on'),
        this.knex.raw('r.end_on::text AS end_on'),
        'r.auto_submit',
        'r.is_active',
        'r.last_run_at',
        'r.last_transfer_id',
        'r.last_error',
        'r.created_at',
      );
  }

  async list(): Promise<RecurringTransfer[]> {
    const rows: unknown = await this.baseQuery().orderBy(
      'r.created_at',
      'desc',
    );

    return rows as RecurringTransfer[];
  }

  async get(id: string): Promise<RecurringTransfer> {
    const rows: unknown = await this.baseQuery().where('r.id', id).limit(1);
    const row = (rows as RecurringTransfer[])[0];

    if (!row) {
      throw new NotFoundException({
        code: 'RECURRING_NOT_FOUND',
        message: 'Recurring transfer not found.',
      });
    }

    return row;
  }

  async create(
    dto: CreateRecurringDto,
    actorUserId: string,
  ): Promise<RecurringTransfer> {
    const template = await this.knex('trf_templates')
      .withSchema(APP_SCHEMA)
      .where({ id: dto.template_id, is_active: true })
      .whereNull('deleted_at')
      .first<{ id: string } | undefined>('id');

    if (!template) {
      throw new NotFoundException({
        code: 'TEMPLATE_NOT_FOUND',
        message: 'Transfer template not found.',
      });
    }

    this.assertShape(
      dto.frequency,
      dto.weekday ?? null,
      dto.day_of_month ?? null,
    );

    const today = await fetchRestaurantToday(this.knex);

    if (dto.start_on < today) {
      throw new UnprocessableEntityException({
        code: 'START_IN_THE_PAST',
        message: 'start_on cannot be in the past.',
      });
    }

    if (dto.end_on && dto.end_on < dto.start_on) {
      throw new UnprocessableEntityException({
        code: 'END_BEFORE_START',
        message: 'end_on cannot be before start_on.',
      });
    }

    const rows = await this.knex('trf_recurring')
      .withSchema(APP_SCHEMA)
      .insert({
        name: dto.name.trim(),
        template_id: dto.template_id,
        frequency: dto.frequency,
        weekday: dto.frequency === 'weekly' ? (dto.weekday ?? null) : null,
        day_of_month:
          dto.frequency === 'monthly' ? (dto.day_of_month ?? null) : null,
        next_run_on: firstRunOn(
          dto.start_on,
          dto.frequency,
          dto.weekday ?? null,
          dto.day_of_month ?? null,
        ),
        end_on: dto.end_on ?? null,
        auto_submit: dto.auto_submit ?? false,
        created_by: actorUserId,
      })
      .returning<{ id: string }[]>('id');

    return this.get(rows[0].id);
  }

  async update(
    id: string,
    dto: UpdateRecurringDto,
  ): Promise<RecurringTransfer> {
    const current = await this.get(id);
    const frequency = dto.frequency ?? current.frequency;
    const weekday = dto.weekday ?? current.weekday;
    const dayOfMonth = dto.day_of_month ?? current.day_of_month;

    this.assertShape(frequency, weekday, dayOfMonth);

    const changes: Record<string, unknown> = {
      frequency,
      weekday: frequency === 'weekly' ? weekday : null,
      day_of_month: frequency === 'monthly' ? dayOfMonth : null,
    };

    if (dto.name !== undefined) changes.name = dto.name.trim();
    if (dto.next_run_on !== undefined) changes.next_run_on = dto.next_run_on;
    if (dto.end_on !== undefined) changes.end_on = dto.end_on;
    if (dto.auto_submit !== undefined) changes.auto_submit = dto.auto_submit;
    if (dto.is_active !== undefined) changes.is_active = dto.is_active;

    await this.knex('trf_recurring')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(changes);

    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    await this.get(id);
    await this.knex('trf_recurring')
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update({ deleted_at: new Date(), is_active: false });
  }

  /*
   * POST /transfers/recurring/:id/run — generate now. A schedule that is
   * already due (next_run_on today or earlier) moves to its next date, so the
   * job does not create a second transfer the same day; a schedule that is not
   * due yet keeps its date.
   */
  async runNow(id: string): Promise<RecurringRunResult> {
    const row = await this.get(id);
    const today = await fetchRestaurantToday(this.knex);

    return this.generate(row, row.next_run_on <= today);
  }

  /*
   * Job: every active schedule that is due.
   */
  async runDue(): Promise<RecurringRunResult[]> {
    const settings = await this.settings.get();

    if (!settings.recurring_enabled) {
      return [];
    }

    const today = await fetchRestaurantToday(this.knex);
    const due = (await this.list()).filter(
      (row) => row.is_active && row.next_run_on <= today,
    );
    const results: RecurringRunResult[] = [];

    for (const row of due) {
      results.push(await this.generate(row, true));
    }

    return results;
  }

  private async generate(
    row: RecurringTransfer,
    advance: boolean,
  ): Promise<RecurringRunResult> {
    const creator = await this.knex('trf_recurring')
      .withSchema(APP_SCHEMA)
      .where({ id: row.id })
      .first<{ created_by: string } | undefined>('created_by');
    const result: RecurringRunResult = {
      recurring_id: row.id,
      transfer_id: null,
      transfer_number: null,
      submitted: false,
      error: null,
    };

    try {
      if (!creator) {
        throw new Error('Schedule owner not found.');
      }

      const detail = await this.transfers.createFromTemplate(
        row.template_id,
        creator.created_by,
        SYSTEM_SCOPE,
      );

      result.transfer_id = detail.id;
      result.transfer_number = detail.transfer_number;

      if (row.auto_submit) {
        await this.transfers.submitTransfer(
          detail.id,
          creator.created_by,
          SYSTEM_SCOPE,
        );
        result.submitted = true;
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Recurring ${row.id} failed: ${result.error ?? ''}`);
    }

    const changes: Record<string, unknown> = {
      last_run_at: new Date(),
      last_transfer_id: result.transfer_id,
      last_error: result.error ? result.error.slice(0, 500) : null,
    };

    if (advance) {
      let next = nextRunAfter(row.next_run_on, row.frequency, row.day_of_month);
      const today = await fetchRestaurantToday(this.knex);

      /* a long outage does not create a burst of old runs */
      while (next <= today) {
        next = nextRunAfter(next, row.frequency, row.day_of_month);
      }

      changes.next_run_on = next;

      if (row.end_on && next > row.end_on) {
        changes.is_active = false;
      }
    }

    await this.knex('trf_recurring')
      .withSchema(APP_SCHEMA)
      .where({ id: row.id })
      .update(changes);

    return result;
  }

  private assertShape(
    frequency: RecurringFrequency,
    weekday: number | null,
    dayOfMonth: number | null,
  ): void {
    if (frequency === 'weekly' && weekday === null) {
      throw new UnprocessableEntityException({
        code: 'WEEKDAY_REQUIRED',
        message: 'weekday (0 = Sunday .. 6 = Saturday) is required for weekly.',
      });
    }

    if (frequency === 'monthly' && dayOfMonth === null) {
      throw new UnprocessableEntityException({
        code: 'DAY_OF_MONTH_REQUIRED',
        message: 'day_of_month (1..28) is required for monthly.',
      });
    }
  }
}
