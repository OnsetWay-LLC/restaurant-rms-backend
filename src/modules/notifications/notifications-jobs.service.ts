import {
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { NotificationsJobsRepository } from './notifications-jobs.repository';
import type {
  JobRunRow,
  NtfSettings,
  ShiftRow,
} from './notifications-jobs.repository';
import { NotificationsService } from './notifications.service';
import type { NotifyInput } from './notifications.types';

const TICK_MS = 60_000;
/*
 * Expired documents / batches are announced when they expire; on the
 * first run the older ones are not all sent at once.
 */
const EXPIRED_RECENT_DAYS = 7;

interface JobContext {
  trx: Knex.Transaction;
  settings: NtfSettings;
  today: string;
}

interface JobDef {
  code: string;
  frequency: 'minute' | 'daily';
  run: (ctx: JobContext) => Promise<number>;
}

interface Match {
  entityId: string;
  /*
   * undefined = still relevant (kept open) but not announced now.
   */
  input?: NotifyInput;
}

/*
 * NTF part N-5 — scheduled notifications. One tick a minute (no extra
 * package): the "minute" jobs every tick, the daily jobs once a
 * restaurant day after daily_run_hour. Each job runs in its own
 * transaction under an advisory lock (safe with several instances).
 * Every job also closes its open notifications that are no longer true
 * (the employee checked in, the document was renewed...).
 */
@Injectable()
export class NotificationsJobsService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(NotificationsJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  readonly jobs: JobDef[] = [
    {
      code: 'shift_starting',
      frequency: 'minute',
      run: (c) => this.shiftStarting(c),
    },
    {
      code: 'absent_today',
      frequency: 'minute',
      run: (c) => this.absentToday(c),
    },
    {
      code: 'missing_checkout',
      frequency: 'minute',
      run: (c) => this.missingCheckout(c),
    },
    {
      code: 'documents_expiry',
      frequency: 'daily',
      run: (c) => this.documentsExpiry(c),
    },
    {
      code: 'contracts_ending',
      frequency: 'daily',
      run: (c) => this.contractsEnding(c),
    },
    {
      code: 'batches_expiry',
      frequency: 'daily',
      run: (c) => this.batchesExpiry(c),
    },
    {
      code: 'period_closing',
      frequency: 'daily',
      run: (c) => this.periodClosing(c),
    },
    {
      code: 'overdue_digest',
      frequency: 'daily',
      run: (c) => this.overdueDigest(c),
    },
    { code: 'retention', frequency: 'daily', run: (c) => this.retention(c) },
  ];

  constructor(
    private readonly repository: NotificationsJobsRepository,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async status(): Promise<(JobRunRow & { frequency: 'minute' | 'daily' })[]> {
    const runs = new Map(
      (await this.repository.jobRuns()).map((row) => [row.job_code, row]),
    );

    return this.jobs.map((job) => ({
      job_code: job.code,
      frequency: job.frequency,
      last_run_at: runs.get(job.code)?.last_run_at ?? null,
      last_run_date: runs.get(job.code)?.last_run_date ?? null,
      last_status: runs.get(job.code)?.last_status ?? null,
      last_count: runs.get(job.code)?.last_count ?? null,
      last_error: runs.get(job.code)?.last_error ?? null,
    }));
  }

  /*
   * POST /notifications/jobs/:code/run — now, whatever the schedule.
   */
  async runNow(code: string): Promise<JobRunRow> {
    const job = this.jobs.find((item) => item.code === code);

    if (!job) {
      throw new NotFoundException({
        code: 'NOTIFICATION_JOB_NOT_FOUND',
        message: `Unknown job ${code}.`,
        jobs: this.jobs.map((item) => item.code),
      });
    }

    const settings = await this.repository.settings();
    const { today } = await this.repository.localNow();

    await this.runJob(job, settings, today);

    const run = (await this.status()).find((row) => row.job_code === code);

    return run as JobRunRow;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const settings = await this.repository.settings();

      if (!settings.scheduler_enabled) return;

      const { today, hour } = await this.repository.localNow();
      const runs = new Map(
        (await this.repository.jobRuns()).map((row) => [row.job_code, row]),
      );

      for (const job of this.jobs) {
        if (job.frequency === 'daily') {
          if (hour < settings.daily_run_hour) continue;
          if (runs.get(job.code)?.last_run_date === today) continue;
        }

        await this.runJob(job, settings, today);
      }
    } catch (error) {
      this.logger.error(`Scheduler tick failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async runJob(
    job: JobDef,
    settings: NtfSettings,
    today: string,
  ): Promise<void> {
    try {
      await this.repository.knex.transaction(async (trx) => {
        if (!(await this.repository.tryJobLock(trx, job.code))) return;

        const count = await job.run({ trx, settings, today });

        await this.repository.recordRun(
          trx,
          job.code,
          today,
          'ok',
          count,
          null,
        );
      });
    } catch (error) {
      const message = (error as Error).message;

      this.logger.error(`Notification job ${job.code} failed: ${message}`);
      await this.repository
        .recordRun(this.repository.knex, job.code, today, 'error', 0, message)
        .catch(() => undefined);
    }
  }

  /*
   * Sends the new matches (dedupe keys not seen yet) and closes the open
   * notifications of this type whose entity is no longer a match.
   * Returns the number of new notifications.
   */
  private async sync(
    trx: Knex.Transaction,
    type: string,
    kind: string,
    matches: Match[],
  ): Promise<number> {
    const keep = new Set(matches.map((match) => match.entityId));

    for (const id of await this.repository.openEntityIds(trx, type)) {
      if (!keep.has(id)) {
        await this.notifications.resolve(trx, { kind, id }, [type]);
      }
    }

    const inputs = matches
      .map((match) => match.input)
      .filter((input): input is NotifyInput => input !== undefined);
    const seen = await this.repository.existingDedupeKeys(
      trx,
      inputs.map((input) => input.dedupeKey as string),
    );
    let sent = 0;

    for (const input of inputs) {
      if (seen.has(input.dedupeKey as string)) continue;

      await this.notifications.notify(trx, input);
      sent += 1;
    }

    return sent;
  }

  /* ------------------------------ attendance ---------------------- */

  private shiftParams(row: ShiftRow): Record<string, unknown> {
    return {
      employee_name: row.employee_name,
      date: row.date,
      start: row.start,
      end: row.end,
      shift_name: row.shift_name,
    };
  }

  private async shiftStarting({ trx, settings }: JobContext): Promise<number> {
    const type = 'attendance.shift_starting';
    const rows =
      settings.shift_reminder_minutes > 0
        ? await this.repository.shiftsStartingWithin(
            trx,
            settings.shift_reminder_minutes,
          )
        : [];

    return this.sync(
      trx,
      type,
      'shift_assignment',
      rows.map((row) => ({
        entityId: row.id,
        input: {
          type,
          params: this.shiftParams(row),
          entity: {
            kind: 'shift_assignment',
            id: row.id,
            label: row.shift_name,
          },
          branchId: row.branch_id,
          recipients: { userIds: [row.user_id] },
          dedupeKey: `${type}:${row.id}`,
        },
      })),
    );
  }

  private async missingCheckout({
    trx,
    settings,
  }: JobContext): Promise<number> {
    const type = 'attendance.missing_checkout';
    const rows =
      settings.missing_checkout_minutes > 0
        ? await this.repository.shiftsMissingCheckout(
            trx,
            settings.missing_checkout_minutes,
          )
        : [];

    return this.sync(
      trx,
      type,
      'shift_assignment',
      rows.map((row) => ({
        entityId: row.id,
        input: {
          type,
          params: this.shiftParams(row),
          entity: {
            kind: 'shift_assignment',
            id: row.id,
            label: row.shift_name,
          },
          branchId: row.branch_id,
          recipients: { userIds: [row.user_id] },
          dedupeKey: `${type}:${row.id}`,
        },
      })),
    );
  }

  /*
   * To whoever follows the branch attendance; grouped per branch and day.
   */
  private async absentToday({ trx, settings }: JobContext): Promise<number> {
    const type = 'attendance.absent_today';
    const rows =
      settings.absent_after_minutes > 0
        ? await this.repository.shiftsAbsent(trx, settings.absent_after_minutes)
        : [];

    return this.sync(
      trx,
      type,
      'shift_assignment',
      rows.map((row) => ({
        entityId: row.id,
        input: {
          type,
          /* 4.10 — with the branch and the day */
          params: {
            ...this.shiftParams(row),
            branch_id: row.branch_id,
            branch_name: row.branch_name,
          },
          entity: {
            kind: 'shift_assignment',
            id: row.id,
            label: row.employee_name,
          },
          branchId: row.branch_id,
          recipients: {
            permissions: [
              { code: 'att.summary.view', branchId: row.branch_id },
            ],
          },
          groupKey: `${type}:${row.branch_id}:${row.date}`,
          dedupeKey: `${type}:${row.id}`,
        },
      })),
    );
  }

  /* ------------------------------ HR ------------------------------ */

  private async documentsExpiry({
    trx,
    settings,
    today,
  }: JobContext): Promise<number> {
    const rows = await this.repository.documentsExpiringBy(
      trx,
      today,
      settings.document_expiry_days,
    );
    const params = (row: (typeof rows)[number]) => ({
      employee_name: row.employee_name,
      document_type: row.document_type,
      document_number: row.document_number,
      expiry_date: row.expiry_date,
      days_left: row.days_left,
    });
    const entity = (row: (typeof rows)[number]) => ({
      kind: 'employee_document',
      id: row.id,
      label: row.document_type,
    });
    const hr = (row: (typeof rows)[number]) => ({
      permissions: [
        { code: 'hr.employee_document.view', branchId: row.branch_id },
      ],
    });
    const expiring = rows.filter((row) => row.days_left >= 0);
    const expired = rows.filter((row) => row.days_left < 0);

    let sent = await this.sync(
      trx,
      'documents.expiring',
      'employee_document',
      expiring.map((row) => ({
        entityId: row.id,
        input: {
          type: 'documents.expiring',
          params: params(row),
          entity: entity(row),
          branchId: row.branch_id,
          recipients: hr(row),
          groupKey: `documents.expiring:${row.branch_id ?? '-'}`,
          dedupeKey: `documents.expiring:${row.id}:${row.expiry_date}`,
        },
      })),
    );

    sent += await this.sync(
      trx,
      'documents.expired',
      'employee_document',
      expired.map((row) => ({
        entityId: row.id,
        input:
          row.days_left >= -EXPIRED_RECENT_DAYS
            ? {
                type: 'documents.expired',
                params: params(row),
                entity: entity(row),
                branchId: row.branch_id,
                recipients: hr(row),
                dedupeKey: `documents.expired:${row.id}:${row.expiry_date}`,
              }
            : undefined,
      })),
    );

    /*
     * The employee himself (expiring or expired, until renewed).
     */
    sent += await this.sync(
      trx,
      'documents.my_expiring',
      'employee_document',
      rows
        .filter((row) => row.user_id !== null)
        .map((row) => ({
          entityId: row.id,
          input:
            row.days_left >= -EXPIRED_RECENT_DAYS
              ? {
                  type: 'documents.my_expiring',
                  params: params(row),
                  entity: entity(row),
                  branchId: row.branch_id,
                  recipients: { userIds: [row.user_id] },
                  dedupeKey: `documents.my_expiring:${row.id}:${row.expiry_date}`,
                }
              : undefined,
        })),
    );

    return sent;
  }

  private async contractsEnding({
    trx,
    settings,
    today,
  }: JobContext): Promise<number> {
    let sent = 0;

    for (const [type, days, probation] of [
      ['documents.contract_ending', settings.contract_ending_days, false],
      ['hr.probation_ending', settings.probation_ending_days, true],
    ] as const) {
      const rows =
        days > 0
          ? await this.repository.contractsEndingBy(trx, today, days, probation)
          : [];

      sent += await this.sync(
        trx,
        type,
        'contract',
        rows.map((row) => ({
          entityId: row.id,
          input: {
            type,
            params: {
              employee_name: row.employee_name,
              contract_type: row.contract_type,
              end_date: row.end_date,
              days_left: row.days_left,
            },
            entity: { kind: 'contract', id: row.id, label: row.employee_name },
            branchId: row.branch_id,
            recipients: {
              permissions: [
                { code: 'hr.contract.view', branchId: row.branch_id },
              ],
            },
            groupKey: `${type}:${row.branch_id ?? '-'}`,
            dedupeKey: `${type}:${row.id}:${row.end_date}`,
          },
        })),
      );
    }

    return sent;
  }

  /* ------------------------------ inventory ----------------------- */

  private async batchesExpiry({ trx, today }: JobContext): Promise<number> {
    const days = await this.repository.nearExpiryDays(trx);
    const rows =
      days > 0 ? await this.repository.batchesExpiringBy(trx, today, days) : [];
    const build = (
      type: string,
      row: (typeof rows)[number],
      grouped: boolean,
    ): NotifyInput => ({
      type,
      params: {
        item_name: row.item_name,
        sku: row.sku,
        batch_no: row.batch_no,
        expiry_date: row.expiry_date,
        days_left: row.days_left,
        qty: Number(row.qty).toFixed(2),
        uom_code: row.uom_code,
        uom_name: row.uom_name,
      },
      entity: {
        kind: 'inventory_batch',
        id: row.batch_id,
        label: row.batch_no,
      },
      branchId: row.branch_id,
      recipients: {
        permissions: [{ code: 'inv.batch.view', branchId: row.branch_id }],
      },
      groupKey: grouped ? `${type}:${row.branch_id ?? '-'}` : undefined,
      dedupeKey: `${type}:${row.batch_id}:${row.branch_id ?? '-'}`,
    });

    let sent = await this.sync(
      trx,
      'inventory.batch_expiring',
      'inventory_batch',
      rows
        .filter((row) => row.days_left >= 0)
        .map((row) => ({
          entityId: row.batch_id,
          input: build('inventory.batch_expiring', row, true),
        })),
    );

    sent += await this.sync(
      trx,
      'inventory.batch_expired',
      'inventory_batch',
      rows
        .filter((row) => row.days_left < 0)
        .map((row) => ({
          entityId: row.batch_id,
          input:
            row.days_left >= -EXPIRED_RECENT_DAYS
              ? build('inventory.batch_expired', row, false)
              : undefined,
        })),
    );

    return sent;
  }

  /* ------------------------------ accounting ---------------------- */

  private async periodClosing({
    trx,
    settings,
    today,
  }: JobContext): Promise<number> {
    const type = 'accounting.period_closing';
    const rows =
      settings.period_closing_days > 0
        ? await this.repository.periodsClosingBy(
            trx,
            today,
            settings.period_closing_days,
          )
        : [];

    return this.sync(
      trx,
      type,
      'accounting_period',
      rows.map((row) => ({
        entityId: row.id,
        input: {
          type,
          params: {
            fiscal_year: row.fiscal_year,
            period_number: row.period_number,
            start_date: row.start_date,
            end_date: row.end_date,
            days_left: row.days_left,
          },
          entity: {
            kind: 'accounting_period',
            id: row.id,
            label: `${row.fiscal_year}-${String(row.period_number).padStart(2, '0')}`,
          },
          recipients: {
            permissions: [{ code: 'acc.period.update', branchId: null }],
          },
          dedupeKey: `${type}:${row.id}`,
        },
      })),
    );
  }

  /* ------------------------------ notifications ------------------- */

  /*
   * One digest a day per user with approvals waiting longer than
   * overdue_approval_hours; yesterday's digest is closed.
   */
  private async overdueDigest({
    trx,
    settings,
    today,
  }: JobContext): Promise<number> {
    const type = 'approvals.overdue_digest';
    const rows =
      settings.overdue_approval_hours > 0
        ? await this.repository.overdueApprovals(
            trx,
            settings.overdue_approval_hours,
          )
        : [];

    return this.sync(
      trx,
      type,
      'approvals_digest',
      rows.map((row) => {
        const id = `${row.user_id}:${today}`;

        return {
          entityId: id,
          input: {
            type,
            params: {
              count: row.count,
              oldest_at: new Date(row.oldest_at).toISOString(),
              hours: settings.overdue_approval_hours,
            },
            entity: { kind: 'approvals_digest', id },
            recipients: { userIds: [row.user_id] },
            dedupeKey: `${type}:${id}`,
          },
        };
      }),
    );
  }

  private async retention({ trx, settings }: JobContext): Promise<number> {
    const result = await this.repository.purge(
      trx,
      settings.retention_read_days,
      settings.retention_all_days,
    );

    return result.recipients;
  }
}
