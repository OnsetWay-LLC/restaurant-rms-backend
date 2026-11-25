import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import type { AddLineDto } from '../orders/dto/order.dto';
import { OrderKitchenService } from '../orders/order-kitchen.service';
import { OrdersService } from '../orders/orders.service';
import { ACTIVE_STATUSES } from '../orders/orders.types';
import type { OrderLineRow } from '../orders/orders.types';

import type { ConvertDraftDto, ListDraftsQueryDto } from './dto/qr-serve.dto';
import { QrNotifyService } from './qr-notify.service';
import { QrSettingsService } from './qr-settings.service';
import { APP, errorCode, errorMessage } from './qr.constants';
import type { AllergyWarning, DraftItemRow, DraftRow } from './qr.types';

/* when one of these comes back the whole order refuses us: stop trying the other items */
const ORDER_LEVEL_CODES = [
  'ORDER_LOCKED',
  'PERMISSION_DENIED',
  'SCOPE_OUT_OF_BOUNDS',
  'POS_ORDER_NOT_YOURS',
  'POS_ORDER_NOT_EDITABLE',
  'POS_ORDER_HAS_PAYMENTS',
  'POS_ORDER_NOT_FOUND',
];

export interface ConvertResult {
  draft_id: string;
  status: string;
  order_id: string;
  converted_items: number;
  failed: { item_id: string; name: string; code: string; message: string }[];
  warnings: { code: string; item_id?: string; message: string }[];
  allergy_warnings: AllergyWarning[];
  customer_id: string | null;
  sent_to_kitchen: boolean;
  kitchen_error: { code: string; message: string } | null;
}

export interface StaffDraftRow extends DraftRow {
  table_code: string;
  section_id: string;
  section_name: string;
  assigned_name: string | null;
  item_count: number;
}

/* Q1: the item shape of the waiter screens (item_name, option_name ...) */
export interface StaffDraftItemView extends Omit<DraftItemRow, 'modifiers'> {
  item_name: string;
  item_names: unknown;
  modifiers: (DraftItemRow['modifiers'][number] & { option_name: string })[];
}

export interface StaffDraftView extends StaffDraftRow {
  items: StaffDraftItemView[];
}

export function staffItemView(item: DraftItemRow): StaffDraftItemView {
  return {
    ...item,
    item_name: item.name,
    item_names: item.names,
    modifiers: item.modifiers.map((m) => ({ ...m, option_name: m.name })),
  };
}

/*
 * F3 - the waiter side of the drafts: list, review, confirm into the POS
 * order of the table (through the exported OrdersService, so every POS rule
 * - modifiers, availability, VIP discount, trail - applies), or reject.
 *
 * Guest items are ADDED to the order that already occupies the table: the
 * session only exists while the table has an active order.
 */
@Injectable()
export class QrConvertService {
  private readonly logger = new Logger(QrConvertService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: OrdersService,
    private readonly orderKitchen: OrderKitchenService,
    private readonly notify: QrNotifyService,
    private readonly settings: QrSettingsService,
    private readonly authContext: AuthorizationContextService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private assertServe(user: AuthenticatedUserContext, branchId: string): void {
    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.qr.serve',
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot serve QR orders in this branch.',
      });
    }
  }

  /* ---------- read ---------- */

  async list(
    query: ListDraftsQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<StaffDraftView[]> {
    assertBranchInScope(scope, query.branch_id);
    this.assertServe(user, query.branch_id);

    const builder = this.db()('qr_order_drafts as d')
      .withSchema(APP)
      .join('tbl_tables as t', 't.id', 'd.table_id')
      .join('tbl_sections as s', 's.id', 't.section_id')
      .leftJoin('sec_users as u', 'u.id', 'd.assigned_user_id')
      .where('d.branch_id', query.branch_id);

    applyBranchScope(builder, 'd.branch_id', scope);

    void builder.where('d.status', query.status ?? 'submitted');

    if (query.mine === 'true') {
      const userId = user.claims.sub;
      const sections = await this.db()('qr_section_waiters')
        .withSchema(APP)
        .where({ user_id: userId })
        .select<{ section_id: string }[]>('section_id');

      void builder.where((b) => {
        void b.where('d.assigned_user_id', userId).orWhere((c) => {
          void c.whereNull('d.assigned_user_id').whereIn(
            't.section_id',
            sections.map((r) => r.section_id),
          );
        });
      });
    }

    const drafts = await builder
      .orderBy('d.submitted_at', 'asc')
      .select<StaffDraftRow[]>(
        'd.*',
        't.code as table_code',
        't.section_id as section_id',
        's.name as section_name',
        'u.full_name as assigned_name',
        this.db().raw(
          `(SELECT count(*) FROM ${APP}.qr_order_draft_items i WHERE i.draft_id = d.id)::int AS item_count`,
        ),
      );

    if (drafts.length === 0) return [];

    const items = await this.db()('qr_order_draft_items')
      .withSchema(APP)
      .whereIn(
        'draft_id',
        drafts.map((d) => d.id),
      )
      .orderBy('created_at', 'asc')
      .select<DraftItemRow[]>('*');

    return drafts.map((draft) => ({
      ...draft,
      items: items.filter((i) => i.draft_id === draft.id).map(staffItemView),
    }));
  }

  private async load(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<DraftRow> {
    const draft = await this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ id })
      .select<DraftRow[]>('*')
      .first();

    if (!draft) {
      throw new NotFoundException({
        code: 'QR_DRAFT_NOT_FOUND',
        message: 'Draft was not found.',
      });
    }

    assertBranchInScope(scope, draft.branch_id);
    this.assertServe(user, draft.branch_id);

    return draft;
  }

  async get(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const draft = await this.load(id, user, scope);
    const [items, table, customer] = await Promise.all([
      this.db()('qr_order_draft_items')
        .withSchema(APP)
        .where({ draft_id: id })
        .orderBy('created_at', 'asc')
        .select<DraftItemRow[]>('*'),
      this.db()('tbl_tables')
        .withSchema(APP)
        .where({ id: draft.table_id })
        .select<{ code: string }[]>('code')
        .first(),
      draft.customer_id
        ? this.db()('crm_customers')
            .withSchema(APP)
            .where({ id: draft.customer_id })
            .select<{ id: string; name: string; segment_code: string }[]>(
              'id',
              'name',
              'segment_code',
            )
            .first()
        : Promise.resolve(undefined),
    ]);

    return {
      ...draft,
      table_code: table?.code ?? null,
      customer: customer ?? null,
      items: items.map(staffItemView),
    };
  }

  /* ---------- reject ---------- */

  async reject(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const draft = await this.load(id, user, scope);
    const [row] = await this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ id, status: 'submitted' })
      .update({
        status: 'rejected',
        reject_reason: reason,
        updated_at: new Date(),
      })
      .returning<DraftRow[]>('*');

    if (!row) {
      throw new ConflictException({
        code: 'QR_DRAFT_NOT_PENDING',
        message: `The draft is already ${draft.status}.`,
      });
    }

    return row;
  }

  /* ---------- convert ---------- */

  async convert(
    id: string,
    dto: ConvertDraftDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ConvertResult> {
    await this.load(id, user, scope);

    return this.run(
      id,
      {
        sendToKitchen: dto.send_to_kitchen ?? false,
        customerId: dto.customer_id,
      },
      user,
      scope,
    );
  }

  /*
   * Direct mode: run the same conversion as the configured service employee
   * and send the new lines to the kitchen. Never throws; on any failure the
   * draft stays "submitted" and the waiter is told.
   */
  async autoConvert(draftId: string): Promise<string> {
    let branchId = '';
    let tableId = '';
    let assigned: string | null = null;

    try {
      const draft = await this.db()('qr_order_drafts')
        .withSchema(APP)
        .where({ id: draftId })
        .select<DraftRow[]>('*')
        .first();

      if (!draft) return 'submitted';

      branchId = draft.branch_id;
      tableId = draft.table_id;
      assigned = draft.assigned_user_id;

      const settings = await this.settings.get(draft.branch_id);

      if (!settings.direct_user_id) {
        throw new ConflictException({
          code: 'QR_DIRECT_NOT_CONFIGURED',
          message: 'Direct mode has no service employee.',
        });
      }

      const authorization = await this.authContext.getContext(
        settings.direct_user_id,
      );
      /*
       * The POS services read only claims.sub and authorization from the
       * user context, so the service employee is built from those two.
       */
      const user = {
        claims: { sub: settings.direct_user_id },
        authorization,
      } as unknown as AuthenticatedUserContext;
      const scope: DataScope = {
        all_branches: authorization.has_tenant_scope,
        branch_ids: authorization.allowed_branches,
        excluded_branch_ids: [],
      };

      assertBranchInScope(scope, draft.branch_id);

      const result = await this.run(
        draftId,
        { sendToKitchen: true },
        user,
        scope,
      );

      if (result.status === 'converted' && !result.kitchen_error) {
        return 'converted';
      }

      throw new ConflictException({
        code: result.kitchen_error?.code ?? 'QR_DIRECT_PARTIAL',
        message:
          result.kitchen_error?.message ?? 'Some items could not be added.',
      });
    } catch (error) {
      this.logger.warn(
        `Direct send of draft ${draftId} failed: ${errorMessage(error)}`,
      );

      if (branchId) {
        await this.notify.push({
          branchId,
          kind: 'draft_direct_failed',
          severity: 'warning',
          title: `A QR order could not be sent automatically (${errorCode(error)}) - please review it`,
          targetRole: 'waiter',
          targetUserId: assigned,
          tableId,
          draftId,
        });
      }

      const current = await this.db()('qr_order_drafts')
        .withSchema(APP)
        .where({ id: draftId })
        .select<{ status: string }[]>('status')
        .first();

      return current?.status ?? 'submitted';
    }
  }

  private async run(
    draftId: string,
    options: { sendToKitchen: boolean; customerId?: string },
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ConvertResult> {
    const userId = user.claims.sub;
    const [claimed] = await this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ id: draftId, status: 'submitted' })
      .update({ status: 'converting', updated_at: new Date() })
      .returning<DraftRow[]>('*');

    if (!claimed) {
      const current = await this.db()('qr_order_drafts')
        .withSchema(APP)
        .where({ id: draftId })
        .select<{ status: string }[]>('status')
        .first();

      throw new ConflictException({
        code: 'QR_DRAFT_NOT_PENDING',
        message: `The draft is ${current?.status ?? 'missing'}, not waiting for the waiter.`,
      });
    }

    const result: ConvertResult = {
      draft_id: draftId,
      status: 'submitted',
      order_id: '',
      converted_items: 0,
      failed: [],
      warnings: [],
      allergy_warnings: claimed.allergy_warnings ?? [],
      customer_id: null,
      sent_to_kitchen: false,
      kitchen_error: null,
    };

    try {
      const table = await this.db()('tbl_tables')
        .withSchema(APP)
        .where({ id: claimed.table_id })
        .select<{ id: string; merged_into: string | null }[]>(
          'id',
          'merged_into',
        )
        .first();
      const order = table
        ? await this.db()('pos_orders')
            .withSchema(APP)
            .where({ table_id: table.merged_into ?? table.id })
            .whereIn('status', ACTIVE_STATUSES)
            .select<{ id: string; customer_id: string | null }[]>(
              'id',
              'customer_id',
            )
            .first()
        : undefined;

      if (!order) {
        throw new ConflictException({
          code: 'QR_NO_ORDER_ON_TABLE',
          message: 'The table has no open order any more.',
        });
      }

      result.order_id = order.id;

      const items = await this.db()('qr_order_draft_items')
        .withSchema(APP)
        .where({ draft_id: draftId })
        .whereNull('converted_at')
        .orderBy('created_at', 'asc')
        .select<DraftItemRow[]>('*');
      const lineIds: string[] = [];

      for (const item of items) {
        const line: AddLineDto = {
          item_id: item.item_id,
          quantity: Number(item.quantity),
          modifiers: item.modifiers.map((m) => ({
            group_id: m.group_id,
            option_id: m.option_id,
          })),
          notes: item.notes ?? undefined,
        };

        try {
          await this.orders.addLine(order.id, line, user, scope);

          const created = await this.db()('pos_order_lines')
            .withSchema(APP)
            .where({ order_id: order.id })
            .orderBy('line_no', 'desc')
            .select<OrderLineRow[]>('*')
            .first();

          if (created) {
            lineIds.push(created.id);
            await this.db()('qr_order_draft_items')
              .withSchema(APP)
              .where({ id: item.id })
              .update({ order_line_id: created.id, converted_at: new Date() });

            /* the guest saw the qr_order price; the order priced it on its own channel */
            if (
              !new Decimal(created.unit_price).eq(item.unit_price) ||
              !new Decimal(created.modifiers_total).eq(item.modifiers_total)
            ) {
              result.warnings.push({
                code: 'QR_PRICE_CHANGED',
                item_id: item.id,
                message: `${item.name}: the guest saw ${item.unit_price}, the order charged ${created.unit_price}.`,
              });
            }
          }

          result.converted_items += 1;
        } catch (error) {
          const code = errorCode(error);

          result.failed.push({
            item_id: item.id,
            name: item.name,
            code,
            message: errorMessage(error),
          });

          if (ORDER_LEVEL_CODES.includes(code)) break;
        }
      }

      /* F9: attach the guest's customer file so the VIP flow of the order applies */
      const customerId = options.customerId ?? claimed.customer_id ?? undefined;

      if (customerId && !order.customer_id && result.converted_items > 0) {
        try {
          await this.orders.update(
            order.id,
            { customer_id: customerId },
            user,
            scope,
          );
          result.customer_id = customerId;
        } catch (error) {
          result.warnings.push({
            code: errorCode(error),
            message: `The customer could not be attached: ${errorMessage(error)}`,
          });
        }
      } else {
        result.customer_id = order.customer_id;
      }

      if (options.sendToKitchen && lineIds.length > 0) {
        try {
          await this.orderKitchen.send(
            order.id,
            { line_ids: lineIds },
            user,
            scope,
          );
          result.sent_to_kitchen = true;
        } catch (error) {
          result.kitchen_error = {
            code: errorCode(error),
            message: errorMessage(error),
          };
        }
      }

      const allDone = result.failed.length === 0;

      await this.db()('qr_order_drafts')
        .withSchema(APP)
        .where({ id: draftId })
        .update(
          allDone
            ? {
                status: 'converted',
                converted_order_id: order.id,
                converted_by: userId,
                converted_at: new Date(),
                updated_at: new Date(),
              }
            : { status: 'submitted', updated_at: new Date() },
        );
      result.status = allDone ? 'converted' : 'submitted';

      return result;
    } catch (error) {
      await this.db()('qr_order_drafts')
        .withSchema(APP)
        .where({ id: draftId, status: 'converting' })
        .update({ status: 'submitted', updated_at: new Date() });

      throw error;
    }
  }
}
