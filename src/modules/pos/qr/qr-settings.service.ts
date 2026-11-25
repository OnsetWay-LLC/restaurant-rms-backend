import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { UpdateQrSettingsDto } from './dto/qr-admin.dto';
import { APP } from './qr.constants';
import type { QrSettingsRow } from './qr.types';

export const DEFAULT_SETTINGS = {
  qr_enabled: true,
  hall_screen_only: false,
  order_mode: 'assisted',
  escalation_minutes: 3,
  allow_phone_entry: true,
  direct_user_id: null,
  connectivity_checked: false,
  connectivity_checked_at: null,
  connectivity_checked_by: null,
  connectivity_note: null,
  pager_notice_date: null,
  pager_decommission_date: null,
  kiosk_payments: ['card'],
  kiosk_idle_seconds: 60,
  kiosk_pos_terminal_id: null,
  kiosk_user_id: null,
  kiosk_card_provider: 'disabled',
  kiosk_card_connector_code: null,
  updated_at: null,
  updated_by: null,
};

/* F3 / F8 / F16 / F11 - per-branch QR settings; a branch with no row uses the defaults. */
@Injectable()
export class QrSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* the stored settings of a branch, or the defaults (never throws) */
  async get(branchId: string): Promise<QrSettingsRow> {
    const row = await this.db()('qr_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<QrSettingsRow[]>('*')
      .first();

    return row ?? { branch_id: branchId, ...DEFAULT_SETTINGS };
  }

  async getForStaff(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    return this.get(branchId);
  }

  async update(
    branchId: string,
    dto: UpdateQrSettingsDto,
    userId: string,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);

    const current = await this.get(branchId);
    const patch: Record<string, unknown> = {};

    if (dto.qr_enabled !== undefined) patch.qr_enabled = dto.qr_enabled;
    if (dto.hall_screen_only !== undefined) {
      patch.hall_screen_only = dto.hall_screen_only;
    }
    if (dto.order_mode !== undefined) patch.order_mode = dto.order_mode;
    if (dto.escalation_minutes !== undefined) {
      patch.escalation_minutes = dto.escalation_minutes;
    }
    if (dto.allow_phone_entry !== undefined) {
      patch.allow_phone_entry = dto.allow_phone_entry;
    }
    if (dto.connectivity_note !== undefined) {
      patch.connectivity_note = dto.connectivity_note;
    }
    if (dto.pager_notice_date !== undefined) {
      patch.pager_notice_date = dto.pager_notice_date.slice(0, 10);
    }
    if (dto.pager_decommission_date !== undefined) {
      patch.pager_decommission_date = dto.pager_decommission_date.slice(0, 10);
    }

    if (dto.connectivity_checked !== undefined) {
      patch.connectivity_checked = dto.connectivity_checked;
      patch.connectivity_checked_at = dto.connectivity_checked
        ? new Date()
        : null;
      patch.connectivity_checked_by = dto.connectivity_checked ? userId : null;
    }

    if (dto.direct_user_id !== undefined) {
      const user = await this.db()('sec_users')
        .withSchema(APP)
        .where({ id: dto.direct_user_id })
        .select<{ id: string; status: string }[]>('id', 'status')
        .first();

      if (!user || user.status !== 'active') {
        throw new UnprocessableEntityException({
          code: 'QR_DIRECT_USER_INVALID',
          message: 'The direct-mode employee does not exist or is not active.',
        });
      }

      patch.direct_user_id = dto.direct_user_id;
    }

    /* Q1 kiosk */
    if (dto.kiosk_payments !== undefined) {
      patch.kiosk_payments = JSON.stringify(dto.kiosk_payments);
    }
    if (dto.kiosk_idle_seconds !== undefined) {
      patch.kiosk_idle_seconds = dto.kiosk_idle_seconds;
    }
    if (dto.kiosk_card_provider !== undefined) {
      patch.kiosk_card_provider = dto.kiosk_card_provider;
    }
    if (dto.kiosk_card_connector_code !== undefined) {
      patch.kiosk_card_connector_code = dto.kiosk_card_connector_code;
    }

    const cardProvider = dto.kiosk_card_provider ?? current.kiosk_card_provider;
    const connectorCode =
      dto.kiosk_card_connector_code === undefined
        ? current.kiosk_card_connector_code
        : dto.kiosk_card_connector_code;

    if (cardProvider === 'connector' && !connectorCode) {
      throw new UnprocessableEntityException({
        code: 'KIOSK_CARD_CONNECTOR_REQUIRED',
        message:
          'The connector card provider needs kiosk_card_connector_code (a connector with the endpoints card_start, card_status and card_cancel).',
      });
    }

    if (dto.kiosk_user_id !== undefined) {
      if (dto.kiosk_user_id !== null) {
        const kioskUser = await this.db()('sec_users')
          .withSchema(APP)
          .where({ id: dto.kiosk_user_id })
          .select<{ id: string; status: string }[]>('id', 'status')
          .first();

        if (!kioskUser || kioskUser.status !== 'active') {
          throw new UnprocessableEntityException({
            code: 'KIOSK_USER_INVALID',
            message: 'The kiosk employee does not exist or is not active.',
          });
        }
      }

      patch.kiosk_user_id = dto.kiosk_user_id;
    }

    if (dto.kiosk_pos_terminal_id !== undefined) {
      if (dto.kiosk_pos_terminal_id !== null) {
        const terminal = await this.db()('pos_terminals')
          .withSchema(APP)
          .where({ id: dto.kiosk_pos_terminal_id })
          .select<
            { id: string; branch_id: string; status: string; kind: string }[]
          >('id', 'branch_id', 'status', 'kind')
          .first();

        if (
          !terminal ||
          terminal.status !== 'active' ||
          terminal.branch_id !== branchId ||
          terminal.kind !== 'pos'
        ) {
          throw new UnprocessableEntityException({
            code: 'KIOSK_TERMINAL_INVALID',
            message:
              'The POS terminal must be an active, non-kiosk terminal of this branch.',
          });
        }
      }

      patch.kiosk_pos_terminal_id = dto.kiosk_pos_terminal_id;
    }

    const mode = (patch.order_mode as string | undefined) ?? current.order_mode;
    const directUser =
      (patch.direct_user_id as string | undefined) ?? current.direct_user_id;

    if (mode === 'direct' && !directUser) {
      throw new UnprocessableEntityException({
        code: 'QR_DIRECT_NOT_CONFIGURED',
        message:
          'Direct mode needs direct_user_id: the employee the QR orders are sent as.',
      });
    }

    const notice =
      (patch.pager_notice_date as string | undefined) ??
      current.pager_notice_date;
    const decommission =
      (patch.pager_decommission_date as string | undefined) ??
      current.pager_decommission_date;

    if (notice && decommission && notice > decommission) {
      throw new UnprocessableEntityException({
        code: 'QR_PAGER_DATES_INVALID',
        message:
          'The pager notice date must not be after the decommission date.',
      });
    }

    patch.updated_at = new Date();
    patch.updated_by = userId;

    await this.db()('qr_settings')
      .withSchema(APP)
      .insert({ branch_id: branchId, ...patch })
      .onConflict('branch_id')
      .merge(patch);

    return this.get(branchId);
  }
}
