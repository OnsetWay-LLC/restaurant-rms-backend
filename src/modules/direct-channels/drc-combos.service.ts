import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import { priceCombo } from './drc-combos';
import { DrcCartService } from './drc-cart.service';
import { DrcMenuService } from './drc-menu.service';
import { DrcSettingsService } from './drc-settings.service';
import type { AddCartComboDto, UpdateCartComboDto } from './dto/drc-n8.dto';
import { APP, qty } from './drc.constants';
import type { CartRow, DrcSessionContext, QuoteIssue } from './drc.types';

const MAX_COMBOS = 20;

/*
 * N8_MISC / FR-DRC-005 - combos in the public cart. The cart stores only
 * (combo_id, quantity, selections); the price always comes from the branch
 * menu in the quote (see DrcCartService.quote).
 */
@Injectable()
export class DrcCombosService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly cart: DrcCartService,
    private readonly menu: DrcMenuService,
    private readonly settings: DrcSettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async add(session: DrcSessionContext, dto: AddCartComboDto) {
    const cart = (await this.cart.openCart(session)) as CartRow;

    if (!cart.branch_id) {
      throw new UnprocessableEntityException({
        code: 'DRC_BRANCH_REQUIRED',
        message:
          'Choose a branch first (PUT /public/direct/cart with branch_code).',
      });
    }

    const branch = await this.settings.branchById(cart.branch_id);
    const menu = await this.menu.branchMenu(
      branch.id,
      this.cart.channelOf(cart.order_type),
    );
    const combo = menu.combos.find(
      (candidate) => candidate.id === dto.combo_id,
    );

    if (!combo) {
      throw new UnprocessableEntityException({
        code: 'DRC_COMBO_UNAVAILABLE',
        message: 'This combo is not on the menu of this branch.',
        combo_id: dto.combo_id,
      });
    }

    const issues: QuoteIssue[] = [];

    priceCombo(combo, dto.selections, issues, 'new');

    if (issues.length > 0) {
      throw new UnprocessableEntityException({
        code: issues[0].code,
        message: issues[0].message,
        issues,
      });
    }

    const count = await this.db()('drc_cart_combos')
      .withSchema(APP)
      .where({ cart_id: cart.id })
      .count<{ count: string }[]>('id as count')
      .first();

    if (Number(count?.count ?? 0) >= MAX_COMBOS) {
      throw new UnprocessableEntityException({
        code: 'DRC_CART_FULL',
        message: `A cart holds at most ${MAX_COMBOS} combos.`,
      });
    }

    await this.db()('drc_cart_combos')
      .withSchema(APP)
      .insert({
        cart_id: cart.id,
        combo_id: dto.combo_id,
        quantity: qty(dto.quantity),
        selections: JSON.stringify(dto.selections),
        notes: dto.notes ?? null,
      });
    await this.touch(cart.id);

    return this.cart.view(session);
  }

  async update(
    session: DrcSessionContext,
    id: string,
    dto: UpdateCartComboDto,
  ) {
    const cart = (await this.cart.openCart(session)) as CartRow;
    const patch: Record<string, unknown> = {};

    if (dto.quantity !== undefined)
      patch.quantity = new Decimal(dto.quantity).toFixed(3);
    if (dto.notes !== undefined) patch.notes = dto.notes;

    if (Object.keys(patch).length > 0) {
      const changed = await this.db()('drc_cart_combos')
        .withSchema(APP)
        .where({ id, cart_id: cart.id })
        .update(patch);

      if (changed === 0) throw this.notFound();

      await this.touch(cart.id);
    }

    return this.cart.view(session);
  }

  async remove(session: DrcSessionContext, id: string) {
    const cart = (await this.cart.openCart(session)) as CartRow;
    const changed = await this.db()('drc_cart_combos')
      .withSchema(APP)
      .where({ id, cart_id: cart.id })
      .delete();

    if (changed === 0) throw this.notFound();

    await this.touch(cart.id);

    return this.cart.view(session);
  }

  private async touch(cartId: string): Promise<void> {
    await this.db()('drc_carts')
      .withSchema(APP)
      .where({ id: cartId })
      .update({ updated_at: new Date() });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'DRC_CART_LINE_NOT_FOUND',
      message: 'The combo line was not found in the cart.',
    });
  }
}
