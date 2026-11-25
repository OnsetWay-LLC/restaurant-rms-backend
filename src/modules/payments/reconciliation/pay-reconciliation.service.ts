import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { DatabaseService } from '../../../database/database.service';
import { PayConfigService } from '../config/pay-config.service';
import { toProviderHttpError } from '../intents/pay-intents.service';
import type {
  ImportStatementDto,
  PagingQueryDto,
  RunReconciliationDto,
} from '../dto/pay.dto';
import { APP } from '../payments.constants';
import type { IntentRow, RefundRow } from '../payments.types';
import type { ProviderSettlementLine } from '../providers/payment-provider';
import { ProviderRegistryService } from '../providers/provider-registry.service';

const TOLERANCE = '0.0005';
const CHUNK = 200;

export type MatchStatus =
  'matched' | 'amount_mismatch' | 'missing_local' | 'ignored' | 'acknowledged';

export interface ReconciliationRow {
  id: string;
  config_id: string;
  provider_code: string;
  period_from: string;
  period_to: string;
  source: 'provider_api' | 'import';
  status: 'draft' | 'matched' | 'has_differences' | 'closed';
  line_count: number;
  matched_count: number;
  mismatch_count: number;
  missing_local_count: number;
  missing_at_provider_count: number;
  provider_gross: string;
  provider_fees: string;
  local_total: string;
  missing_at_provider: unknown;
  note: string | null;
  created_by: string | null;
  created_at: Date;
  closed_by: string | null;
  closed_at: Date | null;
}

export interface ReconciliationLineRow {
  id: string;
  reconciliation_id: string;
  provider_txn_id: string;
  provider_ref: string | null;
  kind: string;
  gross: string;
  fee: string;
  net: string;
  currency: string;
  occurred_at: Date | null;
  intent_id: string | null;
  refund_id: string | null;
  local_amount: string | null;
  match_status: MatchStatus;
  note: string | null;
}

interface MissingAtProvider {
  kind: 'charge' | 'refund';
  id: string;
  provider_id: string | null;
  amount: string;
}

function startOf(date: string): Date {
  return new Date(date.length === 10 ? `${date}T00:00:00.000Z` : date);
}

function endOf(date: string): Date {
  return new Date(date.length === 10 ? `${date}T23:59:59.999Z` : date);
}

/*
 * FR-PAY-014 / BR-PAY-12: provider statement vs local records. A line is
 * matched ONLY by the provider's own id (payment intent / refund id) and the
 * amount; nothing is matched by guess. Everything else is listed for a human.
 */
@Injectable()
export class PayReconciliationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configs: PayConfigService,
    private readonly registry: ProviderRegistryService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async run(dto: RunReconciliationDto, userId: string) {
    const config = await this.configs.getRow(dto.config_id);
    const provider = this.registry.get(config.provider_code);
    let lines: ProviderSettlementLine[];

    try {
      lines = await provider.listSettlementLines(
        this.configs.runtimeOf(config),
        startOf(dto.from),
        endOf(dto.to),
      );
    } catch (error) {
      throw toProviderHttpError(error);
    }

    return this.build(
      config.id,
      config.provider_code,
      'provider_api',
      dto.from,
      dto.to,
      dto.note ?? null,
      lines,
      userId,
    );
  }

  async importStatement(dto: ImportStatementDto, userId: string) {
    const config = await this.configs.getRow(dto.config_id);
    const lines: ProviderSettlementLine[] = dto.lines.map((l) => {
      const fee = new Decimal(l.fee ?? 0);
      const net =
        l.net !== undefined
          ? new Decimal(l.net)
          : new Decimal(l.gross).minus(fee);

      return {
        txn_id: l.txn_id,
        ref: l.ref ?? null,
        kind: l.kind,
        gross: new Decimal(l.gross).toFixed(4),
        fee: fee.toFixed(4),
        net: net.toFixed(4),
        currency: l.currency.toUpperCase(),
        occurred_at: l.occurred_at ? new Date(l.occurred_at) : null,
      };
    });

    return this.build(
      config.id,
      config.provider_code,
      'import',
      dto.from,
      dto.to,
      dto.note ?? null,
      lines,
      userId,
    );
  }

  private async build(
    configId: string,
    providerCode: string,
    source: 'provider_api' | 'import',
    from: string,
    to: string,
    note: string | null,
    rawLines: ProviderSettlementLine[],
    userId: string,
  ) {
    if (new Date(from) > new Date(to)) {
      throw new UnprocessableEntityException({
        code: 'PAY_PERIOD_INVALID',
        message: 'The period start is after its end.',
      });
    }

    const seen = new Set<string>();
    const lines = rawLines.filter((l) => {
      if (seen.has(l.txn_id)) return false;

      seen.add(l.txn_id);

      return true;
    });
    const chargeRefs = lines
      .filter((l) => l.kind === 'charge' && l.ref)
      .map((l) => l.ref as string);
    const refundRefs = lines
      .filter((l) => l.kind === 'refund' && l.ref)
      .map((l) => l.ref as string);
    const intents = new Map<string, IntentRow>();
    const refunds = new Map<string, RefundRow>();

    for (let i = 0; i < chargeRefs.length; i += 500) {
      const rows = await this.db()('pay_intents')
        .withSchema(APP)
        .where({ provider_code: providerCode })
        .whereIn('provider_intent_id', chargeRefs.slice(i, i + 500))
        .select<IntentRow[]>('*');

      for (const r of rows)
        if (r.provider_intent_id) intents.set(r.provider_intent_id, r);
    }

    for (let i = 0; i < refundRefs.length; i += 500) {
      const rows = await this.db()('pay_refunds')
        .withSchema(APP)
        .whereIn('provider_refund_id', refundRefs.slice(i, i + 500))
        .select<RefundRow[]>('*');

      for (const r of rows)
        if (r.provider_refund_id) refunds.set(r.provider_refund_id, r);
    }

    const currency = lines[0]?.currency ?? null;
    let matched = 0;
    let mismatch = 0;
    let missingLocal = 0;
    let gross = new Decimal(0);
    let fees = new Decimal(0);
    const feeUpdates: { intent_id: string; fee: string }[] = [];
    const classified = lines.map((l) => {
      let status: MatchStatus = 'ignored';
      let intentId: string | null = null;
      let refundId: string | null = null;
      let local: string | null = null;

      if (l.kind === 'charge' || l.kind === 'refund') {
        const abs = new Decimal(l.gross).abs();

        if (!currency || l.currency === currency) {
          gross = gross.plus(l.gross);
          fees = fees.plus(l.fee);
        }

        if (l.kind === 'charge') {
          const intent = l.ref ? intents.get(l.ref) : undefined;

          if (intent) {
            intentId = intent.id;
            local = intent.amount_captured;
            status = abs.minus(intent.amount_captured).abs().lte(TOLERANCE)
              ? 'matched'
              : 'amount_mismatch';

            if (status === 'matched')
              feeUpdates.push({
                intent_id: intent.id,
                fee: new Decimal(l.fee).toFixed(4),
              });
          } else {
            status = 'missing_local';
          }
        } else {
          const refund = l.ref ? refunds.get(l.ref) : undefined;

          if (refund) {
            refundId = refund.id;
            intentId = refund.intent_id;
            local = refund.amount;
            status = abs.minus(refund.amount).abs().lte(TOLERANCE)
              ? 'matched'
              : 'amount_mismatch';
          } else {
            status = 'missing_local';
          }
        }

        if (status === 'matched') matched += 1;
        else if (status === 'amount_mismatch') mismatch += 1;
        else missingLocal += 1;
      }

      return { l, status, intentId, refundId, local };
    });

    /* local payments the provider statement does not show */
    const providerCharges = new Set(chargeRefs);
    const providerRefunds = new Set(refundRefs);
    const localIntents = await this.db()('pay_intents')
      .withSchema(APP)
      .where({ provider_code: providerCode, status: 'succeeded' })
      .whereBetween('captured_at', [startOf(from), endOf(to)])
      .select<IntentRow[]>('*');
    const localRefunds = await this.db()('pay_refunds as r')
      .withSchema(APP)
      .join('pay_intents as i', 'i.id', 'r.intent_id')
      .where({ 'i.provider_code': providerCode, 'r.status': 'succeeded' })
      .whereBetween('r.created_at', [startOf(from), endOf(to)])
      .select<RefundRow[]>('r.*');
    const absent: MissingAtProvider[] = [];

    for (const i of localIntents) {
      if (!i.provider_intent_id || !providerCharges.has(i.provider_intent_id)) {
        absent.push({
          kind: 'charge',
          id: i.id,
          provider_id: i.provider_intent_id,
          amount: i.amount_captured,
        });
      }
    }

    for (const r of localRefunds) {
      if (!r.provider_refund_id || !providerRefunds.has(r.provider_refund_id)) {
        absent.push({
          kind: 'refund',
          id: r.id,
          provider_id: r.provider_refund_id,
          amount: r.amount,
        });
      }
    }

    const localTotal = localIntents
      .filter((i) => !currency || i.currency === currency)
      .reduce(
        (s, i) => s.plus(i.amount_captured).minus(i.amount_refunded),
        new Decimal(0),
      );
    const status =
      mismatch + missingLocal + absent.length > 0
        ? 'has_differences'
        : 'matched';

    const reconId = await this.db().transaction(async (trx) => {
      const [recon] = await trx('pay_reconciliations')
        .withSchema(APP)
        .insert({
          config_id: configId,
          provider_code: providerCode,
          period_from: from.slice(0, 10),
          period_to: to.slice(0, 10),
          source,
          status,
          line_count: lines.length,
          matched_count: matched,
          mismatch_count: mismatch,
          missing_local_count: missingLocal,
          missing_at_provider_count: absent.length,
          provider_gross: gross.toFixed(4),
          provider_fees: fees.toFixed(4),
          local_total: localTotal.toFixed(4),
          missing_at_provider: JSON.stringify(absent),
          note,
          created_by: userId,
        })
        .returning<ReconciliationRow[]>('*');

      for (let i = 0; i < classified.length; i += CHUNK) {
        const chunk = classified.slice(i, i + CHUNK);

        if (chunk.length === 0) continue;

        await trx('pay_reconciliation_lines')
          .withSchema(APP)
          .insert(
            chunk.map((c) => ({
              reconciliation_id: recon.id,
              provider_txn_id: c.l.txn_id,
              provider_ref: c.l.ref,
              kind: c.l.kind,
              gross: c.l.gross,
              fee: c.l.fee,
              net: c.l.net,
              currency: c.l.currency,
              occurred_at: c.l.occurred_at,
              intent_id: c.intentId,
              refund_id: c.refundId,
              local_amount: c.local,
              match_status: c.status,
            })),
          );
      }

      /* the provider's real fee replaces the estimate (BR-PAY-11) */
      for (const f of feeUpdates) {
        await trx('pay_intents')
          .withSchema(APP)
          .where({ id: f.intent_id })
          .update({
            fee_amount: f.fee,
            fee_estimated: false,
            updated_at: new Date(),
          });
      }

      return recon.id;
    });

    return this.get(reconId, { limit: 100, offset: 0 });
  }

  async list(query: PagingQueryDto) {
    const items = await this.db()('pay_reconciliations')
      .withSchema(APP)
      .orderBy('created_at', 'desc')
      .limit(query.limit ?? 50)
      .offset(query.offset ?? 0)
      .select<ReconciliationRow[]>('*');

    return { items };
  }

  async get(id: string, query: PagingQueryDto, matchStatus?: string) {
    const recon = await this.db()('pay_reconciliations')
      .withSchema(APP)
      .where({ id })
      .select<ReconciliationRow[]>('*')
      .first();

    if (!recon) {
      throw new NotFoundException({
        code: 'PAY_RECON_NOT_FOUND',
        message: 'Reconciliation was not found.',
      });
    }

    const q = this.db()('pay_reconciliation_lines')
      .withSchema(APP)
      .where({ reconciliation_id: id });

    if (matchStatus) void q.andWhere({ match_status: matchStatus });

    const lines = await q
      .orderBy('occurred_at')
      .limit(query.limit ?? 100)
      .offset(query.offset ?? 0)
      .select<ReconciliationLineRow[]>('*');

    return { ...recon, lines };
  }

  async acknowledge(id: string, lineId: string, note: string) {
    const recon = await this.db()('pay_reconciliations')
      .withSchema(APP)
      .where({ id })
      .select<ReconciliationRow[]>('*')
      .first();

    if (!recon) {
      throw new NotFoundException({
        code: 'PAY_RECON_NOT_FOUND',
        message: 'Reconciliation was not found.',
      });
    }

    if (recon.status === 'closed') {
      throw new ConflictException({
        code: 'PAY_RECON_CLOSED',
        message: 'The reconciliation is closed.',
      });
    }

    const [line] = await this.db()('pay_reconciliation_lines')
      .withSchema(APP)
      .where({ id: lineId, reconciliation_id: id })
      .whereIn('match_status', ['amount_mismatch', 'missing_local'])
      .update({ match_status: 'acknowledged', note })
      .returning<ReconciliationLineRow[]>('*');

    if (!line) {
      throw new NotFoundException({
        code: 'PAY_RECON_LINE_NOT_FOUND',
        message: 'No open difference with this id in the reconciliation.',
      });
    }

    return line;
  }

  async close(id: string, note: string | undefined, userId: string) {
    const recon = await this.db()('pay_reconciliations')
      .withSchema(APP)
      .where({ id })
      .select<ReconciliationRow[]>('*')
      .first();

    if (!recon) {
      throw new NotFoundException({
        code: 'PAY_RECON_NOT_FOUND',
        message: 'Reconciliation was not found.',
      });
    }

    if (recon.status === 'closed') {
      throw new ConflictException({
        code: 'PAY_RECON_CLOSED',
        message: 'The reconciliation is already closed.',
      });
    }

    const open = await this.db()('pay_reconciliation_lines')
      .withSchema(APP)
      .where({ reconciliation_id: id })
      .whereIn('match_status', ['amount_mismatch', 'missing_local'])
      .count('id as count')
      .first<{ count: string } | undefined>();

    if (Number(open?.count ?? 0) > 0) {
      throw new UnprocessableEntityException({
        code: 'PAY_RECON_OPEN_DIFFERENCES',
        message: 'Acknowledge every difference (with a note) before closing.',
        open_differences: Number(open?.count ?? 0),
      });
    }

    const [row] = await this.db()('pay_reconciliations')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'closed',
        closed_by: userId,
        closed_at: new Date(),
        note: note ?? recon.note,
      })
      .returning<ReconciliationRow[]>('*');

    return row;
  }
}
