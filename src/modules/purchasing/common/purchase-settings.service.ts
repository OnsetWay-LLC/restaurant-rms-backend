import { BadRequestException, Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

import type { UpdatePurchaseSettingsDto } from './dto/update-purchase-settings.dto';

const APP = 'app';

export interface PurchaseSettings {
  price_tolerance_pct: string;
  qty_tolerance_pct: string;
  over_receipt_pct: string;
  block_unmatched_invoice: boolean;
  require_po: boolean;
  default_payment_terms_days: number;
  tolerance_amount: string;
  over_receipt_requires_approval: boolean;
  unlinked_return_requires_approval: boolean;
  award_justification_threshold: string;
  rfq_link_valid_days: number;
  qc_required: boolean;
  /* P2: false (default) rejects a goods receipt dated after today */
  allow_future_receipt_date: boolean;
  /* tax group used when a line / quote has none and no agreement sets one */
  default_tax_group_code: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

/*
 * PUR — the owner's purchasing rules (one row).
 */
@Injectable()
export class PurchaseSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  async get(): Promise<PurchaseSettings> {
    const row = await this.databaseService
      .getConnection()<PurchaseSettings>('pur_settings')
      .withSchema(APP)
      .select(
        'price_tolerance_pct',
        'qty_tolerance_pct',
        'over_receipt_pct',
        'block_unmatched_invoice',
        'require_po',
        'default_payment_terms_days',
        'tolerance_amount',
        'over_receipt_requires_approval',
        'unlinked_return_requires_approval',
        'award_justification_threshold',
        'rfq_link_valid_days',
        'qc_required',
        'allow_future_receipt_date',
        'default_tax_group_code',
        'updated_at',
        'updated_by',
      )
      .where('id', 1)
      .first();

    return (
      row ?? {
        price_tolerance_pct: '2.00',
        qty_tolerance_pct: '0.00',
        over_receipt_pct: '0.00',
        block_unmatched_invoice: true,
        require_po: false,
        default_payment_terms_days: 0,
        tolerance_amount: '0.0000',
        over_receipt_requires_approval: true,
        unlinked_return_requires_approval: true,
        award_justification_threshold: '0.0000',
        rfq_link_valid_days: 14,
        qc_required: false,
        allow_future_receipt_date: false,
        default_tax_group_code: null,
        updated_at: null,
        updated_by: null,
      }
    );
  }

  async update(
    dto: UpdatePurchaseSettingsDto,
    actorUserId: string,
  ): Promise<PurchaseSettings> {
    if (!dto || typeof dto !== 'object' || Array.isArray(dto)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Request body must be a JSON object',
      });
    }

    const data: Record<string, unknown> = {};

    for (const key of [
      'price_tolerance_pct',
      'qty_tolerance_pct',
      'over_receipt_pct',
      'block_unmatched_invoice',
      'require_po',
      'default_payment_terms_days',
      'tolerance_amount',
      'over_receipt_requires_approval',
      'unlinked_return_requires_approval',
      'award_justification_threshold',
      'rfq_link_valid_days',
      'qc_required',
      'allow_future_receipt_date',
      'default_tax_group_code',
    ] as const) {
      if (dto[key] !== undefined && dto[key] !== null) data[key] = dto[key];
    }

    if (Object.keys(data).length > 0) {
      await this.databaseService
        .getConnection()('pur_settings')
        .withSchema(APP)
        .where('id', 1)
        .update({ ...data, updated_at: new Date(), updated_by: actorUserId });
    }

    return this.get();
  }
}
