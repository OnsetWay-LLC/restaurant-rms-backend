import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuthorizationContextService } from '../../../auth/authorization/authorization-context.service';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import {
  picksOfSnapshot,
  MenuBuilderService,
} from '../../menu/menu-builder.service';
import type { ResolvedBuilder } from '../../menu/menu-builder.service';
import type { BranchMenuItem } from '../../menu/menu-combos.types';
import type { SalesChannel } from '../../menu/menu-config.types';
import { PosAuthService } from '../auth/pos-auth.service';
import { TerminalsService } from '../terminals/terminals.service';

import type {
  CopyOrderDto,
  DuplicateLineDto,
  EditLineModifiersDto,
  FireCourseDto,
  HoldCourseDto,
  HoldLineDto,
  SwapLineDto,
} from './dto/wave.dto';
import { writeTicketSnapshot } from './kitchen-archive.service';
import { OrderEventsService } from './order-events.service';
import { OrderKitchenService } from './order-kitchen.service';
import { OrdersService } from './orders.service';
import type {
  OrderLineModifierRow,
  OrderLineRow,
  OrderRow,
} from './orders.types';
import { PosMenuService } from './pos-menu.service';
import { PosStockService } from './pos-stock.service';
import { PostSendHooksService } from './post-send-hooks.service';

const APP = 'app';
const MAX_HOLD_MS = 24 * 60 * 60 * 1000;

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof HttpException)) return undefined;

  const body = error.getResponse();

  return typeof body === 'object' && body !== null
    ? (body as { code?: string }).code
    : undefined;
}

function describe(error: unknown): string {
  if (error instanceof HttpException) {
    const body = error.getResponse();

    if (typeof body === 'object' && body !== null) {
      const b = body as { code?: string; message?: string };

      return `${b.code ?? ''} ${b.message ?? ''}`.trim();
    }

    return String(body);
  }

  return error instanceof Error ? error.message : String(error);
}

export interface PickedModifier {
  group_id: string;
  option_id: string;
  group_name: string;
  name: string;
  names: unknown;
  price_delta: string;
}

interface Approval {
  approvedBy: string;
  channel: 'pin' | 'remote' | null;
}

interface SelectionLike {
  group_id: string;
  option_id: string;
}

/* a pos_order_lines row including the hold columns added by pos_wave */
type ActiveLine = OrderLineRow & { held: boolean };

interface DueLine {
  id: string;
  order_id: string;
  held_by: string | null;
  branch_id: string;
}

export interface CopySkipped {
  name: string;
  code: string;
}

/*
 * Line-level operations that are not plain add / update / remove (W2_POS):
 * modifier edits of a sent line (FR-POS-041), item swap (FR-POS-045),
 * duplicate / copy (FR-POS-049) and hold & timed fire (FR-POS-057,
 * FR-POS-056). Everything goes through OrdersService.mutateOrder so the
 * order lock, ownership, status, payments and discount rules are the same
 * as for every other edit.
 */
@Injectable()
export class LineOpsService {
  private readonly logger = new Logger(LineOpsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly orders: OrdersService,
    private readonly orderKitchen: OrderKitchenService,
    private readonly events: OrderEventsService,
    private readonly posMenu: PosMenuService,
    private readonly stock: PosStockService,
    private readonly hooks: PostSendHooksService,
    private readonly posAuth: PosAuthService,
    private readonly terminals: TerminalsService,
    private readonly authorization: AuthorizationContextService,
    private readonly builders: MenuBuilderService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- shared helpers ---------- */

  private async activeLine(
    trx: Knex.Transaction,
    orderId: string,
    lineId: string,
  ): Promise<ActiveLine> {
    const line = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ id: lineId, order_id: orderId })
      .forUpdate()
      .select<ActiveLine[]>('*')
      .first();

    if (!line || line.status !== 'active') {
      throw new NotFoundException({
        code: 'POS_LINE_NOT_FOUND',
        message: 'The line was not found on this order.',
      });
    }

    return line;
  }

  /* same rule as a void: pos.void.apply, then a manager (own right, PIN or remote code) */
  private async approve(
    order: OrderRow,
    user: AuthenticatedUserContext,
    dto: { approver_pin?: string; approver_user_id?: string },
    scope: DataScope,
    ip: string | null,
  ): Promise<Approval> {
    const assignments = user.authorization.assignments;

    if (
      !hasPermissionForBranch(assignments, 'pos.void.apply', order.branch_id)
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot change sent items in this branch.',
      });
    }

    if (
      hasPermissionForBranch(assignments, 'pos.void.approve', order.branch_id)
    ) {
      return { approvedBy: user.claims.sub, channel: null };
    }

    if (!dto.approver_pin) {
      throw new ForbiddenException({
        code: 'VOID_APPROVAL_REQUIRED',
        message: 'Changing a sent item needs a manager PIN.',
      });
    }

    const terminal = await this.terminals.get(order.terminal_id, scope);
    const approver = await this.posAuth.verifyApprover(
      terminal,
      dto.approver_pin,
      'pos.void.approve',
      dto.approver_user_id ?? null,
      ip,
    );

    await this.authorization.getContext(approver.id);

    return { approvedBy: approver.id, channel: approver.approval_channel };
  }

  private async resolveItem(
    order: OrderRow,
    itemId: string,
    requireAvailable: boolean,
  ): Promise<BranchMenuItem> {
    const { item } = await this.posMenu.item(
      order.branch_id,
      order.order_type as SalesChannel,
      itemId,
    );

    if (requireAvailable && !item.available) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_UNAVAILABLE',
        message: 'The item is not available now.',
        reason: item.unavailable_reason,
      });
    }

    return item;
  }

  /* same rules as OrdersService.addLine */
  private pick(
    item: BranchMenuItem,
    selected: SelectionLike[],
  ): PickedModifier[] {
    const seen = new Set<string>();
    const picked: PickedModifier[] = [];

    for (const selection of selected) {
      const group = item.modifier_groups.find(
        (g) => g.id === selection.group_id,
      );
      const option = group?.options.find((o) => o.id === selection.option_id);

      if (!group || !option) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_INVALID',
          message:
            'A selected modifier does not belong to this item or is not active.',
        });
      }

      if (seen.has(option.id)) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_DUPLICATE',
          message: 'The same modifier option was selected twice.',
        });
      }

      seen.add(option.id);
      picked.push({
        group_id: group.id,
        option_id: option.id,
        group_name: group.name,
        name: option.name,
        names: option.names,
        price_delta: option.price_delta,
      });
    }

    for (const group of item.modifier_groups) {
      const count = picked.filter((p) => p.group_id === group.id).length;
      const min = Math.max(group.min_select, group.is_required ? 1 : 0);

      if (count < min || (group.max_select > 0 && count > group.max_select)) {
        throw new UnprocessableEntityException({
          code: 'POS_MODIFIER_COUNT',
          message: `Group "${group.name}" needs between ${min} and ${group.max_select || 'any'} options.`,
        });
      }
    }

    return picked;
  }

  private unitPrice(
    item: BranchMenuItem,
    openPrice: number | undefined,
  ): number {
    if (item.is_open_price) {
      if (openPrice === undefined) {
        throw new UnprocessableEntityException({
          code: 'POS_OPEN_PRICE_REQUIRED',
          message: 'This item needs a price.',
        });
      }

      const min = item.min_amount === null ? 0 : Number(item.min_amount);
      const max = item.max_amount === null ? Infinity : Number(item.max_amount);

      if (openPrice < min || openPrice > max) {
        throw new UnprocessableEntityException({
          code: 'POS_OPEN_PRICE_RANGE',
          message: 'The price is outside the allowed range.',
        });
      }

      return openPrice;
    }

    if (item.price === null) {
      throw new UnprocessableEntityException({
        code: 'POS_ITEM_NO_PRICE',
        message: 'The item has no price in this branch and channel.',
      });
    }

    if (openPrice !== undefined) {
      throw new UnprocessableEntityException({
        code: 'POS_PRICE_NOT_OPEN',
        message: 'This item has a fixed price.',
      });
    }

    return Number(item.price);
  }

  private async insertLine(
    trx: Knex.Transaction,
    order: OrderRow,
    userId: string,
    spec: {
      item: BranchMenuItem;
      quantity: number;
      unitPrice: number;
      picked: PickedModifier[];
      course: number;
      notes: string | null;
      /* E3: the build-your-order picks (already checked) */
      built?: ResolvedBuilder | null;
    },
  ): Promise<OrderLineRow> {
    const modifiersTotal = round3(
      spec.picked.reduce((sum, p) => sum + Number(p.price_delta), 0) +
        Number(spec.built?.extra ?? 0),
    );
    const last = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id })
      .max<{ max: number | null }>('line_no as max')
      .first();
    const [line] = await trx('pos_order_lines')
      .withSchema(APP)
      .insert({
        order_id: order.id,
        line_no: (last?.max ?? 0) + 1,
        item_id: spec.item.id,
        name: spec.item.name,
        names: JSON.stringify(spec.item.names ?? null),
        sku: spec.item.sku,
        quantity: spec.quantity,
        unit_price: spec.unitPrice,
        modifiers_total: modifiersTotal,
        builder: spec.built ? JSON.stringify(spec.built.snapshot) : null,
        builder_extra: spec.built?.extra ?? '0.0000',
        price_source: spec.item.price_source,
        tax_group_code: spec.item.tax_group_code,
        course: spec.course,
        notes: spec.notes,
        created_by: userId,
      })
      .returning<OrderLineRow[]>('*');

    if (spec.picked.length > 0) {
      await this.insertModifiers(trx, line.id, spec.picked);
    }

    return line;
  }

  private async insertModifiers(
    trx: Knex.Transaction,
    lineId: string,
    picked: PickedModifier[],
  ): Promise<void> {
    await trx('pos_order_line_modifiers')
      .withSchema(APP)
      .insert(
        picked.map((p) => ({
          line_id: lineId,
          group_id: p.group_id,
          option_id: p.option_id,
          group_name: p.group_name,
          name: p.name,
          names: JSON.stringify(p.names ?? null),
          price_delta: p.price_delta,
        })),
      );
  }

  private async modifierRows(
    trx: Knex.Transaction,
    lineId: string,
  ): Promise<OrderLineModifierRow[]> {
    const rows = await trx('pos_order_line_modifiers')
      .withSchema(APP)
      .where({ line_id: lineId })
      .select<OrderLineModifierRow[]>('*');

    return rows;
  }

  /* ---------- FR-POS-041 edit modifiers ---------- */

  /*
   * A line not sent yet is edited freely. A line the kitchen has (sent) needs
   * pos.void.apply + a manager approval and a reason, and the kitchen gets a
   * change acknowledgement (FR-POS-060). A ready / served line cannot be
   * edited (the food is made: void and add it again). Modifier options carry
   * no recipe, so the stock issued for the line does not change.
   */
  async editModifiers(
    orderId: string,
    lineId: string,
    dto: EditLineModifiersDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    const info: {
      sent_line: boolean;
      approved_by: string | null;
      stock: 'unchanged';
      before: string[];
      after: string[];
    } = {
      sent_line: false,
      approved_by: null,
      stock: 'unchanged',
      before: [],
      after: [],
    };

    const detail = await this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        const line = await this.activeLine(trx, order.id, lineId);

        if (['ready', 'served'].includes(line.kitchen_status)) {
          throw new ConflictException({
            code: 'POS_LINE_NOT_EDITABLE',
            message:
              'The item was already prepared; void it and add it again instead.',
          });
        }

        const item = await this.resolveItem(order, line.item_id, false);
        const picked = this.pick(item, dto.modifiers);
        const sent = line.kitchen_status === 'sent';
        let approval: Approval | null = null;

        if (sent) {
          if (!dto.reason) {
            throw new UnprocessableEntityException({
              code: 'POS_REASON_REQUIRED',
              message: 'A reason is required to change a sent item.',
            });
          }

          approval = await this.approve(order, user, dto, scope, ip);
        }

        const before = await this.modifierRows(trx, line.id);

        await trx('pos_order_line_modifiers')
          .withSchema(APP)
          .where({ line_id: line.id })
          .delete();

        if (picked.length > 0) await this.insertModifiers(trx, line.id, picked);

        /* E3: builder missing = keep the picks (and their price), null = remove, object = replace */
        const built =
          dto.builder === undefined
            ? undefined
            : await this.builders.resolve(order.branch_id, item, dto.builder);
        const extra =
          built === undefined
            ? Number(line.builder_extra ?? 0)
            : Number(built?.extra ?? 0);
        const modifiersTotal = round3(
          picked.reduce((sum, p) => sum + Number(p.price_delta), 0) + extra,
        );

        await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: line.id })
          .update({
            modifiers_total: modifiersTotal,
            ...(built === undefined
              ? {}
              : {
                  builder: built ? JSON.stringify(built.snapshot) : null,
                  builder_extra: built?.extra ?? '0.0000',
                }),
            updated_at: new Date(),
          });

        info.sent_line = sent;
        info.approved_by = approval?.approvedBy ?? null;
        info.before = before.map((m) => m.name);
        info.after = picked.map((p) => p.name);

        await this.events.append(
          trx,
          order.id,
          'line_modifiers_changed',
          user.claims.sub,
          {
            line_no: line.line_no,
            name: line.name,
            before: info.before,
            after: info.after,
            modifiers_total: modifiersTotal,
            was_modifiers_total: line.modifiers_total,
            sent,
            approved_by: info.approved_by,
            approval_channel: approval?.channel ?? null,
          },
          { lineId: line.id, reason: dto.reason ?? null },
        );

        await this.hooks.recordChange(
          trx,
          order,
          line,
          'modifiers',
          `${line.name}: ${info.before.join(', ') || '-'} -> ${info.after.join(', ') || '-'}`,
          {
            before: info.before,
            after: info.after,
            reason: dto.reason ?? null,
          },
          user.claims.sub,
        );
      },
    );

    return { ...detail, modifiers_edit: info };
  }

  /* ---------- FR-POS-045 swap ---------- */

  async swap(
    orderId: string,
    lineId: string,
    dto: SwapLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    const info: {
      old_line_id: string;
      new_line_id: string;
      sent_line: boolean;
      disposition: 'returned' | 'waste' | null;
      approved_by: string | null;
    } = {
      old_line_id: lineId,
      new_line_id: '',
      sent_line: false,
      disposition: null,
      approved_by: null,
    };

    const detail = await this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        const line = await this.activeLine(trx, order.id, lineId);

        if (line.kitchen_status === 'served') {
          throw new ConflictException({
            code: 'POS_SWAP_NOT_ALLOWED',
            message:
              'The item was already served; void it and add the new one.',
          });
        }

        if (dto.item_id === line.item_id) {
          throw new UnprocessableEntityException({
            code: 'POS_SWAP_SAME_ITEM',
            message:
              'Pick a different item (use the modifiers edit to change options).',
          });
        }

        const item = await this.resolveItem(order, dto.item_id, true);
        const picked = this.pick(item, dto.modifiers ?? []);
        const built = await this.builders.resolve(
          order.branch_id,
          item,
          dto.builder,
        );
        const unitPrice = this.unitPrice(item, dto.open_price);
        const sent = line.kitchen_status !== 'pending';
        const now = new Date();
        let approval: Approval | null = null;
        let disposition: 'returned' | 'waste' | null = null;

        if (sent) {
          approval = await this.approve(order, user, dto, scope, ip);
          disposition =
            dto.disposition ??
            (line.kitchen_status === 'sent' ? 'returned' : 'waste');

          if (disposition === 'returned' && line.kitchen_status !== 'sent') {
            throw new UnprocessableEntityException({
              code: 'POS_VOID_RETURN_NOT_ALLOWED',
              message: 'A prepared item cannot go back to stock; it is waste.',
            });
          }

          await trx('pos_order_lines')
            .withSchema(APP)
            .where({ id: line.id })
            .update({
              status: 'voided',
              removed_by: user.claims.sub,
              removed_at: now,
              remove_reason: dto.reason,
              void_reason_code: dto.reason_code ?? 'wrong_item',
              void_approved_by: approval.approvedBy,
              void_disposition: disposition,
              updated_at: now,
            });

          if (disposition === 'returned') {
            await this.stock.returnStock(
              trx,
              line.id,
              `Swap: ${dto.reason}`,
              user,
            );
          } else {
            await this.stock.keepStock(trx, line.id);
            await this.hooks.recordWaste(
              trx,
              order,
              line,
              new Decimal(line.quantity),
              dto.reason_code ?? 'wrong_item',
              dto.reason,
              user.claims.sub,
              approval.approvedBy,
            );
          }

          await writeTicketSnapshot(trx, line.id, 'voided', user.claims.sub);
        } else {
          await trx('pos_order_lines')
            .withSchema(APP)
            .where({ id: line.id })
            .update({
              status: 'removed',
              removed_by: user.claims.sub,
              removed_at: now,
              remove_reason: dto.reason,
              updated_at: now,
            });
        }

        const created = await this.insertLine(trx, order, user.claims.sub, {
          item,
          quantity: dto.quantity ?? Number(line.quantity),
          unitPrice,
          picked,
          course: line.course,
          notes: line.notes,
          built,
        });

        info.new_line_id = created.id;
        info.sent_line = sent;
        info.disposition = disposition;
        info.approved_by = approval?.approvedBy ?? null;

        await this.events.append(
          trx,
          order.id,
          'line_swapped',
          user.claims.sub,
          {
            from_line_no: line.line_no,
            from_item: line.name,
            to_line_no: created.line_no,
            to_item: item.name,
            quantity: created.quantity,
            sent,
            disposition,
            approved_by: info.approved_by,
            approval_channel: approval?.channel ?? null,
          },
          { lineId: line.id, reason: dto.reason },
        );

        await this.hooks.recordChange(
          trx,
          order,
          line,
          'swap',
          `${line.name} -> ${item.name}`,
          { from: line.name, to: item.name, reason: dto.reason },
          user.claims.sub,
        );
      },
    );

    return { ...detail, swap: info };
  }

  /* ---------- FR-POS-049 duplicate / copy ---------- */

  private async cloneLine(
    trx: Knex.Transaction,
    order: OrderRow,
    source: OrderLineRow,
    mods: OrderLineModifierRow[],
    quantity: number,
    notes: string | null,
    userId: string,
  ): Promise<OrderLineRow> {
    const item = await this.resolveItem(order, source.item_id, true);
    const picked = this.pick(
      item,
      mods.map((m) => ({ group_id: m.group_id, option_id: m.option_id })),
    );
    const unitPrice = this.unitPrice(
      item,
      item.is_open_price ? Number(source.unit_price) : undefined,
    );

    /* E3: the picks are copied and checked again against the template of today */
    const built = await this.builders.resolve(
      order.branch_id,
      item,
      picksOfSnapshot(source.builder),
    );

    return this.insertLine(trx, order, userId, {
      item,
      quantity,
      unitPrice,
      picked,
      course: source.course,
      notes,
      built,
    });
  }

  async duplicateLine(
    orderId: string,
    lineId: string,
    dto: DuplicateLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const info = { new_line_id: '' };
    const detail = await this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        const source = await this.activeLine(trx, order.id, lineId);
        const mods = await this.modifierRows(trx, source.id);
        const created = await this.cloneLine(
          trx,
          order,
          source,
          mods,
          dto.quantity ?? Number(source.quantity),
          source.notes,
          user.claims.sub,
        );

        info.new_line_id = created.id;
        await this.events.append(
          trx,
          order.id,
          'line_duplicated',
          user.claims.sub,
          {
            from_line_no: source.line_no,
            line_no: created.line_no,
            name: created.name,
            quantity: created.quantity,
          },
          { lineId: created.id },
        );
      },
    );

    return { ...detail, duplicate: info };
  }

  /* "same as last time": copy the active lines of another order of the branch */
  async copyFrom(
    orderId: string,
    sourceOrderId: string,
    dto: CopyOrderDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    if (sourceOrderId === orderId) {
      throw new UnprocessableEntityException({
        code: 'POS_COPY_SAME_ORDER',
        message: 'Pick a different order to copy from.',
      });
    }

    const info: { copied: number; skipped: CopySkipped[] } = {
      copied: 0,
      skipped: [],
    };
    const detail = await this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        const source = await trx('pos_orders')
          .withSchema(APP)
          .where({ id: sourceOrderId })
          .select<OrderRow[]>('*')
          .first();

        if (!source) {
          throw new NotFoundException({
            code: 'POS_ORDER_NOT_FOUND',
            message: 'Order was not found.',
          });
        }

        assertBranchInScope(scope, source.branch_id);

        if (source.branch_id !== order.branch_id) {
          throw new UnprocessableEntityException({
            code: 'POS_COPY_OTHER_BRANCH',
            message: 'The order belongs to another branch.',
          });
        }

        if (
          source.responsible_user_id !== user.claims.sub &&
          !hasPermissionForBranch(
            user.authorization.assignments,
            'pos.order.view_all',
            order.branch_id,
          )
        ) {
          throw new ForbiddenException({
            code: 'POS_ORDER_NOT_YOURS',
            message: 'This order belongs to another employee.',
          });
        }

        const lines = await trx('pos_order_lines')
          .withSchema(APP)
          .where({ order_id: source.id, status: 'active' })
          .orderBy('line_no')
          .select<OrderLineRow[]>('*');

        for (const line of lines) {
          try {
            const mods = await this.modifierRows(trx, line.id);

            await this.cloneLine(
              trx,
              order,
              line,
              mods,
              Number(line.quantity),
              dto.include_notes === false ? null : line.notes,
              user.claims.sub,
            );
            info.copied += 1;
          } catch (error) {
            info.skipped.push({
              name: line.name,
              code: errorCode(error) ?? 'POS_COPY_FAILED',
            });
          }
        }

        if (info.copied === 0) {
          throw new UnprocessableEntityException({
            code: 'POS_COPY_NOTHING',
            message: 'No line could be copied from that order.',
            skipped: info.skipped,
          });
        }

        await this.events.append(
          trx,
          order.id,
          'order_lines_copied',
          user.claims.sub,
          {
            from_order_id: source.id,
            from_daily_no: source.daily_no,
            copied: info.copied,
            skipped: info.skipped,
          },
        );
      },
    );

    return { ...detail, copy: info };
  }

  /* ---------- FR-POS-057 hold & timed fire ---------- */

  private fireAt(dto: HoldLineDto): Date | null {
    if (dto.fire_at !== undefined && dto.minutes !== undefined) {
      throw new UnprocessableEntityException({
        code: 'POS_HOLD_TIME_AMBIGUOUS',
        message: 'Send either fire_at or minutes, not both.',
      });
    }

    const at =
      dto.fire_at !== undefined
        ? new Date(dto.fire_at)
        : dto.minutes !== undefined
          ? new Date(Date.now() + dto.minutes * 60_000)
          : null;

    if (at === null) return null;

    const delta = at.getTime() - Date.now();

    if (Number.isNaN(delta) || delta < 0 || delta > MAX_HOLD_MS) {
      throw new UnprocessableEntityException({
        code: 'POS_HOLD_TIME_INVALID',
        message: 'The fire time must be within the next 24 hours.',
      });
    }

    return at;
  }

  async hold(
    orderId: string,
    lineId: string,
    dto: HoldLineDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const at = this.fireAt(dto);

    return this.orders.mutateOrder(orderId, user, scope, async (trx, order) => {
      const line = await this.activeLine(trx, order.id, lineId);

      if (line.kitchen_status !== 'pending') {
        throw new ConflictException({
          code: 'POS_LINE_SENT',
          message: 'The line was already sent to the kitchen.',
        });
      }

      await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({
          held: true,
          fire_at: at,
          held_by: user.claims.sub,
          fire_error: null,
          updated_at: new Date(),
        });
      await this.events.append(
        trx,
        order.id,
        'line_held',
        user.claims.sub,
        {
          line_no: line.line_no,
          name: line.name,
          fire_at: at?.toISOString() ?? null,
        },
        { lineId: line.id },
      );
    });
  }

  async release(
    orderId: string,
    lineId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.orders.mutateOrder(orderId, user, scope, async (trx, order) => {
      const line = await this.activeLine(trx, order.id, lineId);

      if (!line.held) {
        throw new ConflictException({
          code: 'POS_LINE_NOT_HELD',
          message: 'The line is not on hold.',
        });
      }

      await trx('pos_order_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({
          held: false,
          fire_at: null,
          fire_error: null,
          updated_at: new Date(),
        });
      await this.events.append(
        trx,
        order.id,
        'line_released',
        user.claims.sub,
        { line_no: line.line_no, name: line.name },
        { lineId: line.id },
      );
    });
  }

  /* fire a held line now = send exactly that line */
  fire(
    orderId: string,
    lineId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.orderKitchen.send(orderId, { line_ids: [lineId] }, user, scope);
  }

  async holdCourse(
    orderId: string,
    dto: HoldCourseDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const at = this.fireAt(dto);
    let count = 0;
    const detail = await this.orders.mutateOrder(
      orderId,
      user,
      scope,
      async (trx, order) => {
        const updated = await trx('pos_order_lines')
          .withSchema(APP)
          .where({
            order_id: order.id,
            status: 'active',
            kitchen_status: 'pending',
            course: dto.course,
          })
          .update({
            held: true,
            fire_at: at,
            held_by: user.claims.sub,
            fire_error: null,
            updated_at: new Date(),
          });

        if (updated === 0) {
          throw new UnprocessableEntityException({
            code: 'POS_NOTHING_TO_HOLD',
            message: 'There are no unsent items in that course.',
          });
        }

        count = updated;
        await this.events.append(
          trx,
          order.id,
          'course_held',
          user.claims.sub,
          {
            course: dto.course,
            lines: updated,
            fire_at: at?.toISOString() ?? null,
          },
        );
      },
    );

    return { ...detail, hold: { course: dto.course, lines: count } };
  }

  fireCourse(
    orderId: string,
    dto: FireCourseDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.orderKitchen.send(orderId, { course: dto.course }, user, scope);
  }

  /* what is waiting for its fire (for the pass / the waiter) */
  async held(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const rows = await this.db()('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .leftJoin('tbl_tables as t', 't.id', 'o.table_id')
      .where({
        'o.branch_id': branchId,
        'l.status': 'active',
        'l.kitchen_status': 'pending',
        'l.held': true,
      })
      .orderBy([{ column: 'l.fire_at' }, { column: 'l.line_no' }])
      .select<
        {
          line_id: string;
          order_id: string;
          daily_no: number;
          table_code: string | null;
          name: string;
          quantity: string;
          course: number;
          fire_at: Date | null;
          fire_error: string | null;
        }[]
      >(
        'l.id as line_id',
        'o.id as order_id',
        'o.daily_no',
        't.code as table_code',
        'l.name',
        'l.quantity',
        'l.course',
        'l.fire_at',
        'l.fire_error',
      );
    const now = Date.now();

    return {
      items: rows.map((r) => ({
        ...r,
        seconds_left:
          r.fire_at === null
            ? null
            : Math.max(0, Math.round((r.fire_at.getTime() - now) / 1000)),
      })),
    };
  }

  /*
   * Job: fire the held lines whose time came. The send runs as the person who
   * held the line (their rights, their branch scope). A failure (for example
   * missing stock) stops the timer of that line and keeps the reason in
   * fire_error so the waiter sees it and can fire by hand.
   */
  async fireDue(): Promise<number> {
    const due = await this.db()('pos_order_lines as l')
      .withSchema(APP)
      .join('pos_orders as o', 'o.id', 'l.order_id')
      .where({
        'l.held': true,
        'l.status': 'active',
        'l.kitchen_status': 'pending',
      })
      .whereNotNull('l.fire_at')
      .where('l.fire_at', '<=', new Date())
      .orderBy('l.fire_at')
      .limit(200)
      .select<DueLine[]>('l.id', 'l.order_id', 'l.held_by', 'o.branch_id');
    const byOrder = new Map<string, DueLine[]>();

    for (const line of due) {
      byOrder.set(line.order_id, [...(byOrder.get(line.order_id) ?? []), line]);
    }

    let fired = 0;

    for (const [orderId, lines] of byOrder) {
      const holder = lines[0].held_by;

      if (!holder) continue;

      try {
        const authorization = await this.authorization.getContext(holder);
        const user = {
          claims: { sub: holder },
          authorization,
        } as unknown as AuthenticatedUserContext;
        const scope: DataScope = {
          all_branches: false,
          branch_ids: [lines[0].branch_id],
          excluded_branch_ids: [],
        };

        await this.orderKitchen.send(
          orderId,
          { line_ids: lines.map((l) => l.id) },
          user,
          scope,
        );
        fired += lines.length;
      } catch (error) {
        const message = describe(error).slice(0, 300);

        this.logger.warn(`Timed fire failed for order ${orderId}: ${message}`);
        await this.db()('pos_order_lines')
          .withSchema(APP)
          .whereIn(
            'id',
            lines.map((l) => l.id),
          )
          .where({ held: true })
          .update({ fire_at: null, fire_error: message });
      }
    }

    return fired;
  }
}
