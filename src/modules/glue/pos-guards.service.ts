import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { GlueSettingsService } from './glue-settings.service';
import type { BlacklistMode, HoldMode } from './glue-settings.service';
import { APP } from './glue.constants';

type Db = Knex | Knex.Transaction;

export interface TableHold {
  reservation_id: string;
  code: string;
  guest_name: string;
  party_size: number;
  status: string;
  starts_at: Date;
  ends_at: Date;
  /* negative = the booking already started */
  minutes_until_start: number;
  mode: HoldMode;
}

export interface BlacklistWarning {
  customer_id: string;
  reason: string | null;
  mode: BlacklistMode;
}

interface HoldRow {
  id: string;
  code: string;
  guest_name: string;
  party_size: number;
  status: string;
  starts_at: Date;
  ends_at: Date;
}

export interface HoldOptions {
  /* the caller confirmed the warning (mode confirm) or overrides it (mode block) */
  acknowledge?: boolean;
  /* the user holds pos.table_hold.override */
  canOverride: boolean;
  /* the reservation this order seats (never counts as a hold) */
  reservationId?: string | null;
}

/*
 * X1_REMAINING: the two small POS guards that need data of other modules:
 *
 * 1. Table hold. A booked (not yet seated) reservation holds its table from
 *    `pos_table_hold_minutes` before its start until its end. Opening a
 *    dine-in order on that table is handled per glue_settings.pos_table_hold_mode:
 *      off     nothing
 *      warn    the order is opened and the answer carries `table_hold`
 *      confirm 409 POS_TABLE_RESERVED until the request repeats with acknowledge_table_hold=true
 *      block   409 POS_TABLE_RESERVED; only a user with pos.table_hold.override
 *              (and acknowledge_table_hold=true) can go on
 *    A reservation that is being seated from the POS (reservation_id) never blocks itself.
 *
 * 2. CRM blacklist. A customer with is_blacklisted = true on a POS order /
 *    credit-type payment is handled per glue_settings.crm_blacklist_mode:
 *      off nothing, warn the answer carries `customer_warning`,
 *      block 422 POS_CUSTOMER_BLACKLISTED unless the user holds pos.blacklist.override.
 *
 * It reads glue_settings through GlueSettingsService (never inside the
 * caller's transaction) and the data on the connection it is given, so it
 * lives in the DB-only global GlueCoreModule and can never form an import cycle.
 */
@Injectable()
export class PosGuardsService {
  constructor(
    private readonly settings: GlueSettingsService,
    private readonly databaseService: DatabaseService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* the booked reservation that holds a table around `at`, or null */
  async findTableHold(
    db: Db,
    tableId: string,
    at: Date,
    reservationId?: string | null,
  ): Promise<TableHold | null> {
    const settings = await this.settings.get();

    if (settings.pos_table_hold_mode === 'off') return null;

    const until = new Date(
      at.getTime() + settings.pos_table_hold_minutes * 60_000,
    );
    const query = db('drc_reservations')
      .withSchema(APP)
      .where({ table_id: tableId, status: 'booked' })
      .where('ends_at', '>', at)
      .where('starts_at', '<', until);

    if (reservationId) void query.whereNot('id', reservationId);

    const row = await query
      .orderBy('starts_at', 'asc')
      .select<HoldRow[]>(
        'id',
        'code',
        'guest_name',
        'party_size',
        'status',
        'starts_at',
        'ends_at',
      )
      .first();

    if (!row) return null;

    return {
      reservation_id: row.id,
      code: row.code,
      guest_name: row.guest_name,
      party_size: row.party_size,
      status: row.status,
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      minutes_until_start: Math.round(
        (new Date(row.starts_at).getTime() - at.getTime()) / 60_000,
      ),
      mode: settings.pos_table_hold_mode,
    };
  }

  /* returns the hold to report as a warning, or throws 409 POS_TABLE_RESERVED */
  async enforceTableHold(
    db: Db,
    tableId: string,
    options: HoldOptions,
  ): Promise<TableHold | null> {
    const hold = await this.findTableHold(
      db,
      tableId,
      new Date(),
      options.reservationId,
    );

    if (!hold) return null;

    if (hold.mode === 'warn') return hold;

    const acknowledged = options.acknowledge === true;

    if (hold.mode === 'confirm' && acknowledged) return hold;
    if (hold.mode === 'block' && acknowledged && options.canOverride)
      return hold;

    throw new ConflictException({
      code: 'POS_TABLE_RESERVED',
      message:
        hold.mode === 'block'
          ? 'A booked reservation holds this table. Only a manager can open it.'
          : 'A booked reservation holds this table. Confirm to open it anyway.',
      mode: hold.mode,
      can_override: options.canOverride,
      hold,
    });
  }

  /*
   * The POS opened the order FOR a reservation (reservation_id): marks it
   * seated and remembers the order. Runs in the order's transaction.
   */
  async seatReservation(
    trx: Knex.Transaction,
    reservationId: string,
    tableId: string,
    branchId: string,
    orderId: string,
    userId: string,
  ): Promise<void> {
    const row = await trx('drc_reservations')
      .withSchema(APP)
      .where({ id: reservationId })
      .forUpdate()
      .select<
        {
          id: string;
          branch_id: string;
          status: string;
          table_id: string | null;
        }[]
      >('id', 'branch_id', 'status', 'table_id')
      .first();

    if (!row || row.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'POS_RESERVATION_NOT_FOUND',
        message: 'The reservation does not exist in this branch.',
      });
    }

    if (row.status !== 'booked' && row.status !== 'seated') {
      throw new ConflictException({
        code: 'POS_RESERVATION_NOT_ACTIVE',
        message: `The reservation is ${row.status}.`,
      });
    }

    if (row.table_id && row.table_id !== tableId) {
      throw new ConflictException({
        code: 'POS_RESERVATION_OTHER_TABLE',
        message:
          'The reservation is assigned to another table. Release it first or open that table.',
        table_id: row.table_id,
      });
    }

    const patch: Record<string, unknown> = { pos_order_id: orderId };

    if (row.status === 'booked') {
      patch.status = 'seated';
      patch.seated_at = new Date();
    }

    if (!row.table_id) {
      patch.table_id = tableId;
      patch.table_source = 'staff';
      patch.table_assigned_at = new Date();
      patch.table_assigned_by = userId;
    }

    await trx('drc_reservations')
      .withSchema(APP)
      .where({ id: reservationId })
      .update(patch);
  }

  /* the CRM blacklist flag of a customer, for the POS */
  async checkCustomer(
    db: Db,
    customerId: string,
    canOverride: boolean,
  ): Promise<BlacklistWarning | null> {
    const settings = await this.settings.get();

    if (settings.crm_blacklist_mode === 'off') return null;

    const row = await db('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<{ is_blacklisted: boolean; blacklist_reason: string | null }[]>(
        'is_blacklisted',
        'blacklist_reason',
      )
      .first();

    if (!row || !row.is_blacklisted) return null;

    const warning: BlacklistWarning = {
      customer_id: customerId,
      reason: row.blacklist_reason,
      mode: settings.crm_blacklist_mode,
    };

    if (settings.crm_blacklist_mode === 'warn' || canOverride) return warning;

    throw new UnprocessableEntityException({
      code: 'POS_CUSTOMER_BLACKLISTED',
      message:
        'This customer is blacklisted. A manager must approve before the customer can be used on an order.',
      customer_id: customerId,
      reason: row.blacklist_reason,
    });
  }

  /* every booked reservation that holds a table of the branch now (floor plan): table id -> the earliest hold */
  async holdsForBranch(branchId: string): Promise<Map<string, TableHold>> {
    const settings = await this.settings.get();
    const out = new Map<string, TableHold>();

    if (settings.pos_table_hold_mode === 'off') return out;

    const at = new Date();
    const until = new Date(
      at.getTime() + settings.pos_table_hold_minutes * 60_000,
    );
    const rows = await this.db()('drc_reservations')
      .withSchema(APP)
      .where({ branch_id: branchId, status: 'booked' })
      .whereNotNull('table_id')
      .where('ends_at', '>', at)
      .where('starts_at', '<', until)
      .orderBy('starts_at', 'asc')
      .select<(HoldRow & { table_id: string })[]>(
        'id',
        'code',
        'guest_name',
        'party_size',
        'status',
        'starts_at',
        'ends_at',
        'table_id',
      );

    for (const row of rows) {
      if (out.has(row.table_id)) continue;

      out.set(row.table_id, {
        reservation_id: row.id,
        code: row.code,
        guest_name: row.guest_name,
        party_size: row.party_size,
        status: row.status,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
        minutes_until_start: Math.round(
          (new Date(row.starts_at).getTime() - at.getTime()) / 60_000,
        ),
        mode: settings.pos_table_hold_mode,
      });
    }

    return out;
  }

  /* the trx-less helper for read-only screens (QR session, floor) */
  async holdOfTable(tableId: string): Promise<TableHold | null> {
    return this.findTableHold(this.db(), tableId, new Date());
  }
}
