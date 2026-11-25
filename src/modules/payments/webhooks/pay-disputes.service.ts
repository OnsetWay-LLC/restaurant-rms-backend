import { Injectable, NotFoundException } from '@nestjs/common';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type { PagingQueryDto } from '../dto/pay.dto';
import { APP } from '../payments.constants';
import type { DisputeRow, IntentRow } from '../payments.types';
import type { ProviderDisputeState } from '../providers/payment-provider';

/* FR-PAY-013: chargebacks arrive by webhook; staff add notes and follow up */
@Injectable()
export class PayDisputesService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async upsertFromProvider(
    providerCode: string,
    state: ProviderDisputeState,
  ): Promise<{ dispute: DisputeRow; intent_id: string | null }> {
    let intentId: string | null = null;

    if (state.provider_intent_id) {
      const intent = await this.db()('pay_intents')
        .withSchema(APP)
        .where({
          provider_code: providerCode,
          provider_intent_id: state.provider_intent_id,
        })
        .select<Pick<IntentRow, 'id'>[]>('id')
        .first();

      intentId = intent?.id ?? null;
    }

    const closed = state.outcome !== null;
    const [row] = await this.db()('pay_disputes')
      .withSchema(APP)
      .insert({
        intent_id: intentId,
        provider_code: providerCode,
        provider_dispute_id: state.provider_dispute_id,
        provider_intent_id: state.provider_intent_id,
        amount: state.amount,
        currency: state.currency,
        reason: state.reason,
        status: state.status,
        outcome: state.outcome,
        evidence_due_by: state.evidence_due_by,
        closed_at: closed ? new Date() : null,
      })
      .onConflict(['provider_code', 'provider_dispute_id'])
      .merge({
        intent_id: intentId,
        status: state.status,
        outcome: state.outcome,
        evidence_due_by: state.evidence_due_by,
        closed_at: closed ? new Date() : null,
        updated_at: new Date(),
      })
      .returning<DisputeRow[]>('*');

    return { dispute: row, intent_id: intentId };
  }

  async list(query: PagingQueryDto, scope: DataScope, status?: string) {
    const q = this.db()('pay_disputes as d')
      .withSchema(APP)
      .leftJoin('pay_intents as i', 'i.id', 'd.intent_id');

    /* a dispute without a local payment is tenant-level; branch-scoped users see their own */
    applyBranchScope(q, 'i.branch_id', scope);

    if (status) void q.where('d.status', status);

    const items = await q
      .orderBy('d.created_at', 'desc')
      .limit(query.limit ?? 50)
      .offset(query.offset ?? 0)
      .select<DisputeRow[]>('d.*');

    return { items };
  }

  async setNote(id: string, note: string, userId: string): Promise<DisputeRow> {
    const [row] = await this.db()('pay_disputes')
      .withSchema(APP)
      .where({ id })
      .update({ note, updated_by: userId, updated_at: new Date() })
      .returning<DisputeRow[]>('*');

    if (!row) {
      throw new NotFoundException({
        code: 'PAY_DISPUTE_NOT_FOUND',
        message: 'Dispute was not found.',
      });
    }

    return row;
  }
}
