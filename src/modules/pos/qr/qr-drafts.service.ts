import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { DatabaseService } from '../../../database/database.service';
import { CustomersService } from '../../crm/customers/customers.service';
import {
  MenuBuilderService,
  picksOfSnapshot,
} from '../../menu/menu-builder.service';
import { MenuMealService } from '../../menu/menu-meal.service';

import type {
  AddDraftItemDto,
  DraftContactDto,
  SubmitDraftDto,
  UpdateDraftItemDto,
} from './dto/qr-public.dto';
import { QrConvertService } from './qr-convert.service';
import { QrIdentityService } from './qr-identity.service';
import { QrMenuService } from './qr-menu.service';
import { QrNotifyService } from './qr-notify.service';
import { QrRequestsService } from './qr-requests.service';
import { sentDraftsOf } from './qr-sent-drafts';
import { trackerTokenOf } from './qr-tracker-token';
import { QrSettingsService, qrGuestRules } from './qr-settings.service';
import { APP, errorCode, isUnique } from './qr.constants';
import type {
  AllergyWarning,
  DraftItemRow,
  DraftRow,
  LooseSessionContext,
} from './qr.types';

const MAX_ITEMS = 60;
const MAX_PENDING_DRAFTS = 5;

function lineTotal(item: DraftItemRow): Decimal {
  return new Decimal(item.unit_price)
    .plus(item.modifiers_total)
    .times(item.quantity);
}

/*
 * F2 / F3 / F9 - the shared draft of a table session. Every phone on the
 * table adds to ONE open draft; each item remembers the device that added
 * it (for splitting the bill by item later). Submitting turns the draft into
 * a "submitted" draft for the waiter (assisted) or sends it on at once
 * (direct).
 */
@Injectable()
export class QrDraftsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly menu: QrMenuService,
    private readonly notify: QrNotifyService,
    private readonly settings: QrSettingsService,
    private readonly requests: QrRequestsService,
    private readonly customers: CustomersService,
    private readonly convert: QrConvertService,
    private readonly identity: QrIdentityService,
    private readonly builders: MenuBuilderService,
    private readonly meals: MenuMealService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async findOpen(sessionId: string): Promise<DraftRow | undefined> {
    return this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ session_id: sessionId, status: 'open' })
      .select<DraftRow[]>('*')
      .first();
  }

  private async openDraft(ctx: LooseSessionContext): Promise<DraftRow> {
    const existing = await this.findOpen(ctx.session.id);

    if (existing) return existing;

    try {
      const [row] = await this.db()('qr_order_drafts')
        .withSchema(APP)
        .insert({
          branch_id: ctx.table.branch_id,
          table_id: ctx.table.id,
          session_id: ctx.session.id,
        })
        .returning<DraftRow[]>('*');

      return row;
    } catch (error) {
      if (isUnique(error)) {
        const raced = await this.findOpen(ctx.session.id);

        if (raced) return raced;
      }

      throw error;
    }
  }

  private async touch(draftId: string): Promise<void> {
    await this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ id: draftId })
      .update({ updated_at: new Date() });
  }

  /* ---------- read ---------- */

  async state(ctx: LooseSessionContext) {
    const settings = await this.settings.get(ctx.table.branch_id);
    const identity = await this.identity.get();
    const draft = await this.findOpen(ctx.session.id);
    const items = draft
      ? await this.db()('qr_order_draft_items')
          .withSchema(APP)
          .where({ draft_id: draft.id })
          .orderBy('created_at', 'asc')
          .select<DraftItemRow[]>('*')
      : [];
    const submitted = await sentDraftsOf(this.db(), ctx.table.id);
    const total = items.reduce(
      (sum, i) => sum.plus(lineTotal(i)),
      new Decimal(0),
    );

    return {
      table: { code: ctx.table.code },
      order_mode: settings.order_mode,
      allow_phone_entry: settings.allow_phone_entry,
      ...qrGuestRules(settings, ctx.order !== null),
      restaurant_name: identity.restaurant_name,
      branding: identity.branding,
      draft: draft
        ? {
            id: draft.id,
            note: draft.note,
            has_contact: !!draft.customer_phone,
            total: total.toFixed(4),
            items: items.map((i) => ({
              id: i.id,
              device_id: i.device_id,
              item_id: i.item_id,
              name: i.name,
              names: i.names,
              quantity: i.quantity,
              unit_price: i.unit_price,
              modifiers_total: i.modifiers_total,
              modifiers: i.modifiers,
              builder: i.builder ?? null,
              builder_extra: i.builder_extra,
              combo_id: i.combo_id ?? null,
              meal: i.combo_snapshot ?? null,
              notes: i.notes,
              line_total: lineTotal(i).toFixed(4),
            })),
          }
        : null,
      sent_drafts: submitted,
      requests: await this.requests.listForSession(ctx),
    };
  }

  /* ---------- edit ---------- */

  /* E8: a meal is ONE draft item; the waiter's convert re-checks it through the POS */
  private async addMeal(ctx: LooseSessionContext, dto: AddDraftItemDto) {
    const menu = await this.menu.menu(ctx.table.branch_id);
    const meal = this.meals.resolve(menu, {
      combo_id: dto.combo_id as string,
      quantity: dto.quantity,
      combo: dto.combo,
    });
    const draft = await this.openDraft(ctx);
    const count = await this.db()('qr_order_draft_items')
      .withSchema(APP)
      .where({ draft_id: draft.id })
      .count<{ count: string }[]>({ count: '*' })
      .first();

    if (Number(count?.count ?? 0) >= MAX_ITEMS) {
      throw new UnprocessableEntityException({
        code: 'QR_DRAFT_FULL',
        message: `A draft can hold at most ${MAX_ITEMS} items. Send it to the waiter first.`,
      });
    }

    await this.db()('qr_order_draft_items')
      .withSchema(APP)
      .insert({
        draft_id: draft.id,
        device_id: dto.device_id,
        item_id: meal.components[0].item.id,
        name: meal.combo.name,
        names: JSON.stringify(meal.combo.names ?? null),
        quantity: dto.quantity,
        unit_price: meal.price.unit_price,
        modifiers_total: '0.0000',
        modifiers: '[]',
        combo_id: meal.combo.id,
        combo_selection: JSON.stringify(dto.combo),
        combo_snapshot: JSON.stringify(meal.snapshot),
        notes: dto.notes ?? null,
      });
    await this.touch(draft.id);

    return this.state(ctx);
  }

  async addItem(ctx: LooseSessionContext, dto: AddDraftItemDto) {
    if (dto.combo_id !== undefined) return this.addMeal(ctx, dto);

    const item = await this.menu.item(ctx.table.branch_id, dto.item_id);
    const picked = this.menu.validateModifiers(item, dto.modifiers ?? []);
    const built = await this.builders.resolve(
      ctx.table.branch_id,
      item,
      dto.builder,
    );
    /* the builder extra rides inside modifiers_total, like on the POS line */
    const modifiersTotal = picked.reduce(
      (sum, p) => sum.plus(p.price_delta),
      new Decimal(built?.extra ?? 0),
    );
    const draft = await this.openDraft(ctx);
    const count = await this.db()('qr_order_draft_items')
      .withSchema(APP)
      .where({ draft_id: draft.id })
      .count<{ count: string }[]>({ count: '*' })
      .first();

    if (Number(count?.count ?? 0) >= MAX_ITEMS) {
      throw new UnprocessableEntityException({
        code: 'QR_DRAFT_FULL',
        message: `A draft can hold at most ${MAX_ITEMS} items. Send it to the waiter first.`,
      });
    }

    await this.db()('qr_order_draft_items')
      .withSchema(APP)
      .insert({
        draft_id: draft.id,
        device_id: dto.device_id,
        item_id: item.id,
        name: item.name,
        names: JSON.stringify(item.names ?? null),
        quantity: dto.quantity,
        unit_price: item.price,
        modifiers_total: modifiersTotal.toFixed(4),
        modifiers: JSON.stringify(picked),
        builder: built ? JSON.stringify(built.snapshot) : null,
        builder_extra: built?.extra ?? '0.0000',
        notes: dto.notes ?? null,
      });
    await this.touch(draft.id);

    return this.state(ctx);
  }

  private async ownItem(
    ctx: LooseSessionContext,
    itemId: string,
    deviceId: string,
  ): Promise<DraftItemRow> {
    const item = await this.db()('qr_order_draft_items as i')
      .withSchema(APP)
      .join('qr_order_drafts as d', 'd.id', 'i.draft_id')
      .where({
        'i.id': itemId,
        'd.session_id': ctx.session.id,
        'd.status': 'open',
      })
      .select<DraftItemRow[]>('i.*')
      .first();

    if (!item) {
      throw new NotFoundException({
        code: 'QR_ITEM_NOT_FOUND',
        message: 'This item is not in the open draft of your table.',
      });
    }

    if (item.device_id !== deviceId) {
      throw new ForbiddenException({
        code: 'QR_ITEM_NOT_YOURS',
        message: 'This item was added from another phone at the table.',
      });
    }

    return item;
  }

  async updateItem(
    ctx: LooseSessionContext,
    itemId: string,
    dto: UpdateDraftItemDto,
  ) {
    const item = await this.ownItem(ctx, itemId, dto.device_id);
    const patch: Record<string, unknown> = {};

    if (dto.quantity !== undefined) patch.quantity = dto.quantity;
    if (dto.notes !== undefined) patch.notes = dto.notes;

    if (Object.keys(patch).length > 0) {
      await this.db()('qr_order_draft_items')
        .withSchema(APP)
        .where({ id: item.id })
        .update(patch);
      await this.touch(item.draft_id);
    }

    return this.state(ctx);
  }

  async removeItem(ctx: LooseSessionContext, itemId: string, deviceId: string) {
    const item = await this.ownItem(ctx, itemId, deviceId);

    await this.db()('qr_order_draft_items')
      .withSchema(APP)
      .where({ id: item.id })
      .delete();
    await this.touch(item.draft_id);

    return this.state(ctx);
  }

  /* ---------- F9 optional phone ---------- */

  /*
   * The phone is only used to find an EXISTING customer (VIP + allergy
   * warnings for the waiter). It never creates a customer, never records a
   * marketing consent, and the answer does not say whether it was found.
   */
  async setContact(ctx: LooseSessionContext, dto: DraftContactDto) {
    const settings = await this.settings.get(ctx.table.branch_id);

    if (!settings.allow_phone_entry) {
      throw new ForbiddenException({
        code: 'QR_PHONE_DISABLED',
        message: 'Entering a phone number is not enabled.',
      });
    }

    const phone = await this.customers.parsePhone(dto.phone);
    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ phone })
      .whereNull('anonymized_at')
      .whereNull('merged_into')
      .select<{ id: string }[]>('id')
      .first();
    let warnings: AllergyWarning[] | null = null;

    if (customer) {
      warnings = await this.db()('crm_customer_preferences')
        .withSchema(APP)
        .where({ customer_id: customer.id, preference_type: 'allergy' })
        .select<AllergyWarning[]>('value', 'severity');
    }

    const draft = await this.openDraft(ctx);

    await this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ id: draft.id })
      .update({
        customer_phone: phone,
        customer_id: customer?.id ?? null,
        allergy_warnings: warnings ? JSON.stringify(warnings) : null,
        updated_at: new Date(),
      });

    return { saved: true };
  }

  /* ---------- submit ---------- */

  async submit(ctx: LooseSessionContext, dto: SubmitDraftDto) {
    const draft = await this.findOpen(ctx.session.id);

    if (!draft) {
      throw new UnprocessableEntityException({
        code: 'QR_DRAFT_EMPTY',
        message: 'There is nothing to send. Add items first.',
      });
    }

    const items = await this.db()('qr_order_draft_items')
      .withSchema(APP)
      .where({ draft_id: draft.id })
      .select<DraftItemRow[]>('*');

    if (items.length === 0) {
      throw new UnprocessableEntityException({
        code: 'QR_DRAFT_EMPTY',
        message: 'There is nothing to send. Add items first.',
      });
    }

    const pending = await this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ session_id: ctx.session.id })
      .whereIn('status', ['submitted', 'converting'])
      .count<{ count: string }[]>({ count: '*' })
      .first();

    if (Number(pending?.count ?? 0) >= MAX_PENDING_DRAFTS) {
      throw new UnprocessableEntityException({
        code: 'QR_TOO_MANY_PENDING',
        message: 'Several orders are still waiting for the waiter.',
      });
    }

    /* F13: the menu may have changed since the item was added */
    const invalid: { item_id: string; name: string; code: string }[] = [];

    for (const row of items) {
      try {
        if (row.combo_id) {
          this.meals.resolve(await this.menu.menu(ctx.table.branch_id), {
            combo_id: row.combo_id,
            quantity: Number(row.quantity),
            combo: row.combo_selection as never,
          });
          continue;
        }

        const menuItem = await this.menu.item(ctx.table.branch_id, row.item_id);

        this.menu.validateModifiers(
          menuItem,
          row.modifiers.map((m) => ({
            group_id: m.group_id,
            option_id: m.option_id,
          })),
        );
        await this.builders.resolve(
          ctx.table.branch_id,
          menuItem,
          picksOfSnapshot(row.builder),
        );
      } catch (error) {
        invalid.push({
          item_id: row.id,
          name: row.name,
          code: errorCode(error),
        });
      }
    }

    if (invalid.length > 0) {
      throw new UnprocessableEntityException({
        code: 'QR_DRAFT_INVALID',
        message:
          'Some items can no longer be ordered. Remove them and send again.',
        items: invalid,
      });
    }

    const settings = await this.settings.get(ctx.table.branch_id);
    const assigned = await this.notify.assignWaiter(
      ctx.table.section_id,
      ctx.order?.responsible_user_id ?? null,
    );
    const [updated] = await this.db()('qr_order_drafts')
      .withSchema(APP)
      .where({ id: draft.id, status: 'open' })
      .update({
        status: 'submitted',
        mode: settings.order_mode,
        note: dto.note ?? draft.note,
        assigned_user_id: assigned,
        submitted_at: new Date(),
        updated_at: new Date(),
      })
      .returning<DraftRow[]>('*');

    if (!updated) {
      throw new UnprocessableEntityException({
        code: 'QR_DRAFT_EMPTY',
        message: 'There is nothing to send. Add items first.',
      });
    }

    const allergies = updated.allergy_warnings?.length ?? 0;

    await this.notify.push({
      branchId: ctx.table.branch_id,
      kind: 'draft_submitted',
      severity: allergies > 0 ? 'warning' : 'info',
      title: `Table ${ctx.table.code} sent an order (${items.length} items)${allergies > 0 ? ' - ALLERGY WARNING' : ''}`,
      targetRole: 'waiter',
      targetUserId: assigned,
      tableId: ctx.table.id,
      draftId: updated.id,
    });

    let status = updated.status;

    /* direct mode: straight to the kitchen; any failure leaves it for the waiter */
    if (settings.order_mode === 'direct') {
      status = await this.convert.autoConvert(updated.id);
    }

    /* C10: when the draft became an order on the spot, hand back its number and tracker */
    let orderNo: string | null = null;
    let trackerToken: string | null = null;

    if (status === 'converted') {
      try {
        const done = await this.db()('qr_order_drafts as d')
          .withSchema(APP)
          .join('pos_orders as o', 'o.id', 'd.converted_order_id')
          .where('d.id', updated.id)
          .select<{ order_id: string; branch_id: string; daily_no: number }[]>(
            'o.id as order_id',
            'o.branch_id',
            'o.daily_no',
          )
          .first();

        if (done) {
          orderNo = String(done.daily_no);
          trackerToken = await trackerTokenOf(this.db(), done.order_id, {
            branchId: done.branch_id,
          });
        }
      } catch {
        /* the order exists either way; the guest just gets no number now */
      }
    }

    return {
      draft_id: updated.id,
      status,
      mode: settings.order_mode,
      items: items.length,
      order_no: orderNo,
      tracker_token: trackerToken,
    };
  }
}
