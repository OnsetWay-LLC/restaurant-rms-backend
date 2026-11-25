import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type {
  CreatePrinterDto,
  PrintJobsQueryDto,
  ReprintDto,
  UpdatePrinterDto,
} from './dto/kds.dto';
import { PrinterProviderRegistry } from './printer-provider';
import type { PrintDocument, PrintItemLine } from './printer-provider';
import { APP, isUnique } from './kds.types';
import type { StationSettingsRow } from './kds.types';

export const MAX_PRINT_ATTEMPTS = 3;

const PRINTER_PURPOSES = [
  'kitchen_tickets',
  'customer_receipts',
  'reports',
  'labels',
];
const PRINTER_CONNECTIONS = ['network', 'usb', 'bluetooth'];
const PRINTER_PAPERS = ['80mm', '58mm', 'a4', 'a5'];

export interface PrinterRow {
  id: string;
  branch_id: string;
  name: string;
  provider_key: string;
  address: string | null;
  device_id: string | null;
  is_active: boolean;
  consecutive_failures: number;
  last_status: string;
  last_error: string | null;
  last_ok_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
  purpose: string;
  connection_type: string;
  paper_width: string;
  copies: number;
  is_default_for_purpose: boolean;
}

export interface PrintJobRow {
  id: string;
  branch_id: string;
  ticket_id: string;
  station_id: string | null;
  printer_id: string | null;
  rerouted_from_printer_id: string | null;
  kind: 'ticket' | 'reprint';
  parent_job_id: string | null;
  status: 'queued' | 'printed' | 'failed' | 'rerouted';
  attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  error_code: string | null;
  payload: Omit<PrintDocument, 'job_id'>;
  requested_by: string | null;
  printed_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

interface DocHeader {
  daily_no: number;
  order_type: string;
  table_code: string | null;
  station_name: string | null;
  fired_at: Date | null;
}

interface DocItem {
  id: string;
  line_id: string;
  name: string;
  quantity: string;
  course: number;
  notes: string | null;
}

@Injectable()
export class KdsPrintService {
  private readonly logger = new Logger(KdsPrintService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: PrinterProviderRegistry,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- printers ---------- */

  async listPrinters(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const items = await this.db()('kds_printers')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .orderBy('name')
      .select<PrinterRow[]>('*');

    return { items, providers: this.registry.keys() };
  }

  /*
   * The printer settings (purpose, connection, paper, copies, default).
   * The address / device rule applies when connection_type is sent, so old
   * clients that only send name / address keep working.
   */
  private cleanSettings(
    input: {
      purpose?: unknown;
      connection_type?: unknown;
      paper_width?: unknown;
      copies?: unknown;
      is_default_for_purpose?: unknown;
    },
    current?: PrinterRow,
  ): {
    purpose: string;
    connection_type: string;
    paper_width: string;
    copies: number;
    is_default_for_purpose: boolean;
  } {
    const bad = (field: string): UnprocessableEntityException =>
      new UnprocessableEntityException({
        code: 'PRINTER_FIELD_INVALID',
        message: `'${field}' has a value that is not allowed.`,
        field,
      });
    const pick = (
      field: 'purpose' | 'connection_type' | 'paper_width',
      allowed: string[],
      fallback: string,
    ): string => {
      const value = input[field];

      if (value === undefined || value === null) {
        return current ? current[field] : fallback;
      }

      if (typeof value !== 'string' || !allowed.includes(value))
        throw bad(field);

      return value;
    };
    let copies = current ? current.copies : 1;

    if (input.copies !== undefined && input.copies !== null) {
      if (
        typeof input.copies !== 'number' ||
        !Number.isInteger(input.copies) ||
        input.copies < 1 ||
        input.copies > 5
      ) {
        throw bad('copies');
      }

      copies = input.copies;
    }

    let isDefault = current ? current.is_default_for_purpose : false;

    if (
      input.is_default_for_purpose !== undefined &&
      input.is_default_for_purpose !== null
    ) {
      if (typeof input.is_default_for_purpose !== 'boolean') {
        throw bad('is_default_for_purpose');
      }

      isDefault = input.is_default_for_purpose;
    }

    return {
      purpose: pick('purpose', PRINTER_PURPOSES, 'kitchen_tickets'),
      connection_type: pick('connection_type', PRINTER_CONNECTIONS, 'network'),
      paper_width: pick('paper_width', PRINTER_PAPERS, '80mm'),
      copies,
      is_default_for_purpose: isDefault,
    };
  }

  private assertConnection(
    connectionType: string,
    address: string | null,
    deviceId: string | null,
  ): void {
    if (connectionType === 'network' && !address?.trim()) {
      throw new UnprocessableEntityException({
        code: 'PRINTER_ADDRESS_REQUIRED',
        message: 'A network printer needs an address (IP or host).',
      });
    }

    if (
      (connectionType === 'usb' || connectionType === 'bluetooth') &&
      !deviceId
    ) {
      throw new UnprocessableEntityException({
        code: 'PRINTER_DEVICE_REQUIRED',
        message: 'A USB or Bluetooth printer needs a device_id.',
      });
    }
  }

  async createPrinter(dto: CreatePrinterDto, scope: DataScope) {
    assertBranchInScope(scope, dto.branch_id);

    const provider = dto.provider_key ?? 'mock';

    this.assertProvider(provider);

    const settings = this.cleanSettings(dto);

    if (dto.connection_type !== undefined && dto.connection_type !== null) {
      this.assertConnection(
        settings.connection_type,
        dto.address ?? null,
        dto.device_id ?? null,
      );
    }

    try {
      return await this.db().transaction(async (trx) => {
        if (settings.is_default_for_purpose) {
          await trx('kds_printers')
            .withSchema(APP)
            .where({ branch_id: dto.branch_id, purpose: settings.purpose })
            .update({ is_default_for_purpose: false });
        }

        const [row] = await trx('kds_printers')
          .withSchema(APP)
          .insert({
            branch_id: dto.branch_id,
            name: dto.name.trim(),
            provider_key: provider,
            address: dto.address ?? null,
            device_id: dto.device_id ?? null,
            ...settings,
          })
          .returning<PrinterRow[]>('*');

        return row;
      });
    } catch (error) {
      if (isUnique(error)) {
        throw new UnprocessableEntityException({
          code: 'KDS_PRINTER_EXISTS',
          message: 'A printer with this name exists in the branch.',
        });
      }

      throw error;
    }
  }

  private assertProvider(key: string): void {
    if (!this.registry.get(key)) {
      throw new UnprocessableEntityException({
        code: 'KDS_PRINTER_PROVIDER_UNKNOWN',
        message: `Printer provider "${key}" is not installed. Available: ${this.registry.keys().join(', ')}.`,
      });
    }
  }

  private async printer(id: string, scope: DataScope): Promise<PrinterRow> {
    const row = await this.db()('kds_printers')
      .withSchema(APP)
      .where({ id })
      .select<PrinterRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'KDS_PRINTER_NOT_FOUND',
        message: 'Printer was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async updatePrinter(id: string, dto: UpdatePrinterDto, scope: DataScope) {
    const current = await this.printer(id, scope);

    const patch: Record<string, unknown> = { updated_at: new Date() };

    if (dto.name !== undefined) patch.name = dto.name.trim();

    if (dto.provider_key !== undefined) {
      this.assertProvider(dto.provider_key);
      patch.provider_key = dto.provider_key;
    }

    if (dto.address !== undefined) patch.address = dto.address;
    if (dto.device_id !== undefined) patch.device_id = dto.device_id;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    const touchesSettings =
      dto.purpose !== undefined ||
      dto.connection_type !== undefined ||
      dto.paper_width !== undefined ||
      dto.copies !== undefined ||
      dto.is_default_for_purpose !== undefined;
    const settings = this.cleanSettings(dto, current);

    if (touchesSettings) {
      Object.assign(patch, settings);
    }

    if (dto.connection_type !== undefined && dto.connection_type !== null) {
      this.assertConnection(
        settings.connection_type,
        dto.address !== undefined ? dto.address : current.address,
        dto.device_id !== undefined ? dto.device_id : current.device_id,
      );
    }

    try {
      return await this.db().transaction(async (trx) => {
        if (touchesSettings && settings.is_default_for_purpose) {
          await trx('kds_printers')
            .withSchema(APP)
            .where({ branch_id: current.branch_id, purpose: settings.purpose })
            .whereNot({ id })
            .update({ is_default_for_purpose: false });
        }

        const [row] = await trx('kds_printers')
          .withSchema(APP)
          .where({ id })
          .update(patch)
          .returning<PrinterRow[]>('*');

        return row;
      });
    } catch (error) {
      if (isUnique(error)) {
        throw new UnprocessableEntityException({
          code: 'KDS_PRINTER_EXISTS',
          message: 'A printer with this name exists in the branch.',
        });
      }

      throw error;
    }
  }

  async testPrinter(id: string, scope: DataScope) {
    const printer = await this.printer(id, scope);
    const provider = this.registry.get(printer.provider_key);

    if (!provider) {
      this.assertProvider(printer.provider_key);

      return null;
    }

    const result = await provider.print(printer, {
      job_id: 'test',
      ticket_id: 'test',
      reprint: false,
      order_no: 0,
      order_type: 'test',
      table_code: null,
      station_name: null,
      fired_at: null,
      paper_width: printer.paper_width,
      copies: printer.copies,
      items: [
        {
          name: 'TEST PRINT',
          quantity: '1',
          course: 1,
          notes: null,
          modifiers: [],
        },
      ],
    });

    await this.recordPrinterResult(printer.id, result.ok, result.error ?? null);

    return { printer_id: printer.id, ...result };
  }

  private async recordPrinterResult(
    printerId: string,
    ok: boolean,
    error: string | null,
  ): Promise<void> {
    await this.db()('kds_printers')
      .withSchema(APP)
      .where({ id: printerId })
      .update(
        ok
          ? {
              consecutive_failures: 0,
              last_status: 'ok',
              last_error: null,
              last_ok_at: new Date(),
            }
          : {
              consecutive_failures: this.db().raw('consecutive_failures + 1'),
              last_status: 'failing',
              last_error: error?.slice(0, 300) ?? null,
            },
      );
  }

  /* ---------- jobs ---------- */

  async listJobs(query: PrintJobsQueryDto, scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    const items = await this.db()('kds_print_jobs')
      .withSchema(APP)
      .where({ branch_id: query.branch_id })
      .modify((q) => {
        if (query.status) void q.where('status', query.status);
        if (query.ticket_id) void q.where('ticket_id', query.ticket_id);
      })
      .orderBy('created_at', 'desc')
      .limit(200)
      .select<PrintJobRow[]>('*');

    return { items };
  }

  /*
   * Queue a print job for the items just fired on a ticket. Returns null when
   * the station has no printer (digital KDS only: no job, no error).
   */
  async enqueue(
    trx: Knex.Transaction,
    ticketId: string,
    itemIds: string[],
    kind: 'ticket' | 'reprint',
    requestedBy: string | null,
    printerOverride: string | null,
    parentJobId: string | null,
  ): Promise<string | null> {
    const ticket = await trx('kds_tickets')
      .withSchema(APP)
      .where({ id: ticketId })
      .select<
        {
          id: string;
          branch_id: string;
          station_id: string | null;
          order_id: string;
        }[]
      >('id', 'branch_id', 'station_id', 'order_id')
      .first();

    if (!ticket) return null;

    const settings = ticket.station_id
      ? await trx('kds_station_settings')
          .withSchema(APP)
          .where({ station_id: ticket.station_id })
          .select<StationSettingsRow[]>('*')
          .first()
      : undefined;
    let printerId = printerOverride ?? settings?.printer_id ?? null;

    if (!printerId) {
      /* no printer for the station: the branch default for kitchen tickets, if any */
      const fallback = await trx('kds_printers')
        .withSchema(APP)
        .where({
          branch_id: ticket.branch_id,
          purpose: 'kitchen_tickets',
          is_default_for_purpose: true,
          is_active: true,
        })
        .select<{ id: string }[]>('id')
        .first();

      printerId = fallback?.id ?? null;
    }

    if (!printerId) return null;

    const header = await trx('kds_tickets as k')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'k.order_id')
      .leftJoin('tbl_tables as t', 't.id', 'o.table_id')
      .leftJoin('kds_stations as s', 's.id', 'k.station_id')
      .where({ 'k.id': ticketId })
      .select<DocHeader[]>(
        'o.daily_no',
        'o.order_type',
        't.code as table_code',
        's.name as station_name',
        'k.fired_at',
      )
      .first();

    if (!header) return null;

    const items = await trx('kds_ticket_items as i')
      .withSchema(APP)
      .join('pos_order_lines as l', 'l.id', 'i.line_id')
      .where('i.ticket_id', ticketId)
      .modify((q) => {
        if (itemIds.length > 0) void q.whereIn('i.id', itemIds);
      })
      .orderBy([{ column: 'i.course' }, { column: 'l.line_no' }])
      .select<DocItem[]>(
        'i.id',
        'i.line_id',
        'i.name',
        'i.quantity',
        'i.course',
        'l.notes',
      );
    const mods = items.length
      ? await trx('pos_order_line_modifiers')
          .withSchema(APP)
          .whereIn(
            'line_id',
            items.map((i) => i.line_id),
          )
          .select<{ line_id: string; name: string }[]>('line_id', 'name')
      : [];
    const lines: PrintItemLine[] = items.map((i) => ({
      name: i.name,
      quantity: i.quantity,
      course: i.course,
      notes: i.notes,
      modifiers: mods.filter((m) => m.line_id === i.line_id).map((m) => m.name),
    }));
    const payload: Omit<PrintDocument, 'job_id'> = {
      ticket_id: ticketId,
      reprint: kind === 'reprint',
      order_no: header.daily_no,
      order_type: header.order_type,
      table_code: header.table_code,
      station_name: header.station_name,
      fired_at: header.fired_at ? header.fired_at.toISOString() : null,
      items: lines,
    };
    const [job] = await trx('kds_print_jobs')
      .withSchema(APP)
      .insert({
        branch_id: ticket.branch_id,
        ticket_id: ticketId,
        station_id: ticket.station_id,
        printer_id: printerId,
        kind,
        parent_job_id: parentJobId,
        payload: JSON.stringify(payload),
        requested_by: requestedBy,
      })
      .returning<{ id: string }[]>('id');

    return job.id;
  }

  async reprintTicket(
    ticketId: string,
    dto: ReprintDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const ticket = await this.db()('kds_tickets')
      .withSchema(APP)
      .where({ id: ticketId })
      .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
      .first();

    if (!ticket) {
      throw new NotFoundException({
        code: 'KDS_TICKET_NOT_FOUND',
        message: 'Ticket was not found.',
      });
    }

    assertBranchInScope(scope, ticket.branch_id);

    if (dto.printer_id) {
      const printer = await this.printer(dto.printer_id, scope);

      if (printer.branch_id !== ticket.branch_id) {
        throw new UnprocessableEntityException({
          code: 'KDS_PRINTER_INVALID',
          message: 'The printer belongs to another branch.',
        });
      }
    }

    return this.db().transaction(async (trx) => {
      const last = await trx('kds_print_jobs')
        .withSchema(APP)
        .where({ ticket_id: ticketId })
        .orderBy('created_at', 'desc')
        .select<{ id: string }[]>('id')
        .first();
      const jobId = await this.enqueue(
        trx,
        ticketId,
        [],
        'reprint',
        user.claims.sub,
        dto.printer_id ?? null,
        last?.id ?? null,
      );

      if (!jobId) {
        throw new UnprocessableEntityException({
          code: 'KDS_NO_PRINTER',
          message: 'The station has no printer; pass printer_id.',
        });
      }

      return {
        job_id: jobId,
        parent_job_id: last?.id ?? null,
        status: 'queued',
      };
    });
  }

  async reprintJob(
    jobId: string,
    dto: ReprintDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const job = await this.db()('kds_print_jobs')
      .withSchema(APP)
      .where({ id: jobId })
      .select<{ id: string; ticket_id: string; branch_id: string }[]>(
        'id',
        'ticket_id',
        'branch_id',
      )
      .first();

    if (!job) {
      throw new NotFoundException({
        code: 'KDS_PRINT_JOB_NOT_FOUND',
        message: 'Print job was not found.',
      });
    }

    assertBranchInScope(scope, job.branch_id);

    return this.reprintTicket(job.ticket_id, dto, user, scope);
  }

  /* ---------- worker ---------- */

  /* claims due jobs (SKIP LOCKED) and attempts each one */
  async processDue(): Promise<number> {
    const claimed = await this.db().transaction(async (trx) => {
      const r: { rows: PrintJobRow[] } = await trx.raw(
        `SELECT * FROM ${APP}.kds_print_jobs
          WHERE status IN ('queued','rerouted') AND next_attempt_at <= now()
          ORDER BY next_attempt_at
          LIMIT 20
          FOR UPDATE SKIP LOCKED`,
      );

      if (r.rows.length > 0) {
        await trx('kds_print_jobs')
          .withSchema(APP)
          .whereIn(
            'id',
            r.rows.map((j) => j.id),
          )
          .update({
            next_attempt_at: trx.raw("now() + interval '30 seconds'"),
          });
      }

      return r.rows;
    });

    for (const job of claimed) {
      await this.attempt(job);
    }

    return claimed.length;
  }

  private async attempt(job: PrintJobRow): Promise<void> {
    const printer = job.printer_id
      ? await this.db()('kds_printers')
          .withSchema(APP)
          .where({ id: job.printer_id })
          .select<PrinterRow[]>('*')
          .first()
      : undefined;
    let ok = false;
    let code: string | null = null;
    let error: string | null = null;

    if (!printer || !printer.is_active) {
      code = 'PRINTER_INACTIVE';
      error = 'The printer is missing or switched off.';
    } else {
      const provider = this.registry.get(printer.provider_key);

      if (!provider) {
        code = 'PRINTER_PROVIDER_UNKNOWN';
        error = `Provider ${printer.provider_key} is not installed.`;
      } else {
        try {
          const result = await provider.print(printer, {
            ...job.payload,
            job_id: job.id,
            paper_width: printer.paper_width,
            copies: printer.copies,
          });

          ok = result.ok;
          code = result.error_code ?? null;
          error = result.error ?? null;
        } catch (caught) {
          code = 'PRINTER_ERROR';
          error = caught instanceof Error ? caught.message : String(caught);
        }
      }
    }

    if (printer) await this.recordPrinterResult(printer.id, ok, error);

    if (ok) {
      await this.db()('kds_print_jobs')
        .withSchema(APP)
        .where({ id: job.id })
        .update({
          status: 'printed',
          attempts: job.attempts + 1,
          printed_at: new Date(),
          last_error: null,
          error_code: null,
          updated_at: new Date(),
        });

      return;
    }

    const attempts = job.attempts + 1;

    if (attempts < MAX_PRINT_ATTEMPTS) {
      /* exponential backoff: 2 s, 4 s */
      const delaySeconds = 2 ** attempts;

      await this.db()('kds_print_jobs')
        .withSchema(APP)
        .where({ id: job.id })
        .update({
          attempts,
          last_error: error?.slice(0, 300) ?? null,
          error_code: code,
          next_attempt_at: this.db().raw(`now() + (? * interval '1 second')`, [
            delaySeconds,
          ]),
          updated_at: new Date(),
        });

      return;
    }

    const settings = job.station_id
      ? await this.db()('kds_station_settings')
          .withSchema(APP)
          .where({ station_id: job.station_id })
          .select<StationSettingsRow[]>('*')
          .first()
      : undefined;
    const fallbackId = settings?.fallback_printer_id ?? null;

    /* BR-KDS-07: 3 failures on the primary printer -> the station's fallback printer */
    if (
      fallbackId &&
      !job.rerouted_from_printer_id &&
      fallbackId !== job.printer_id
    ) {
      this.logger.warn(
        `Print job ${job.id}: printer ${job.printer_id ?? '-'} failed ${attempts} times, rerouting to ${fallbackId}.`,
      );
      await this.db()('kds_print_jobs')
        .withSchema(APP)
        .where({ id: job.id })
        .update({
          status: 'rerouted',
          printer_id: fallbackId,
          rerouted_from_printer_id: job.printer_id,
          attempts: 0,
          last_error: error?.slice(0, 300) ?? null,
          error_code: code,
          next_attempt_at: new Date(),
          updated_at: new Date(),
        });

      return;
    }

    this.logger.error(
      `CRITICAL: print job ${job.id} failed on every printer (${code ?? 'unknown'}); the ticket stays on the KDS screen.`,
    );
    await this.db()('kds_print_jobs')
      .withSchema(APP)
      .where({ id: job.id })
      .update({
        status: 'failed',
        attempts,
        last_error: error?.slice(0, 300) ?? null,
        error_code: code,
        updated_at: new Date(),
      });
  }
}
