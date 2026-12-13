import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type { MappingKey } from '../../accounting/accounting.constants';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type {
  ListWalletTxQueryDto,
  WalletAdjustDto,
  WalletTopupDto,
} from '../dto/crm-extra.dto';

const APP = 'app';

/* money received for a top-up lands in these accounts */
const TOPUP_TENDER: Record<string, MappingKey> = {
  cash: 'cash_drawer',
  card: 'card_clearing',
  bank_transfer: 'cash_main',
};

export interface WalletTxRow {
  id: string;
  customer_id: string;
  tx_type: string;
  amount: string;
  balance_after: string;
  branch_id: string;
  method: string | null;
  funding: { branch_id: string; amount: string }[] | null;
  reference_type: string | null;
  reference_id: string | null;
  idempotency_key: string;
  reason: string | null;
  journal_entry_id: string | null;
  cash_session_id: string | null;
  reverses_id: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface FundingPart {
  branch_id: string;
  amount: string;
}

interface CustomerLite {
  id: string;
  anonymized_at: Date | null;
  merged_into: string | null;
}

/*
 * FR-CRM-008 + decision A5 — the customer wallet: stored cash value.
 *
 * - One wallet per customer; the balance is never negative.
 * - The ledger (crm_wallet_transactions) is append-only; every operation
 *   carries an Idempotency-Key, and a correction is a new transaction.
 * - Each branch is its own legal entity, so the liability sits in the
 *   books of the branch that took the money (crm_wallet_funding). A spend
 *   at another branch is a normal sale there whose "payment" is posted
 *   against the funding branch's customer_deposits account; the posting
 *   engine then settles the two books through the mother.
 */
@Injectable()
export class WalletService {
  private decimalsCache: { value: number; at: number } | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ----------------------------- reads ---------------------------- */

  async get(customerId: string) {
    await this.requireCustomer(this.db(), customerId, false);

    const [wallet, funding] = await Promise.all([
      this.db()('crm_wallets')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .select<{ balance: string; updated_at: Date }[]>(
          'balance',
          'updated_at',
        )
        .first(),
      this.db()('crm_wallet_funding as f')
        .withSchema(APP)
        .join('branches as b', 'b.id', 'f.branch_id')
        .where('f.customer_id', customerId)
        .andWhere('f.balance', '>', 0)
        .select<{ branch_id: string; branch_name: string; balance: string }[]>(
          'f.branch_id',
          'b.name as branch_name',
          'f.balance',
        ),
    ]);

    const digits = await this.decimals();

    return {
      customer_id: customerId,
      balance: new Decimal(wallet?.balance ?? 0).toFixed(digits),
      funding_by_branch: funding.map((part) => ({
        ...part,
        balance: new Decimal(part.balance).toFixed(digits),
      })),
      currency_decimals: digits,
      updated_at: wallet?.updated_at ?? null,
    };
  }

  async list(customerId: string, query: ListWalletTxQueryDto) {
    await this.requireCustomer(this.db(), customerId, false);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.db()('crm_wallet_transactions')
      .withSchema(APP)
      .where({ customer_id: customerId });
    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<WalletTxRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    const digits = await this.decimals();
    const actorIds = [
      ...new Set(
        items
          .map((r) => (r as { created_by?: string | null }).created_by)
          .filter((v): v is string => !!v),
      ),
    ];
    const names = new Map<string, string>();

    if (actorIds.length > 0) {
      const users = await this.db()('users')
        .withSchema(APP)
        .whereIn('id', actorIds)
        .select<{ id: string; full_name: string | null }[]>('id', 'full_name');

      for (const u of users) if (u.full_name) names.set(u.id, u.full_name);
    }

    return {
      items: items.map((row) => ({
        ...this.present(row, digits),
        /* B12 */
        created_by_name:
          names.get((row as { created_by?: string | null }).created_by ?? '') ??
          null,
      })),
      total: Number(count),
      page,
      limit,
      currency_decimals: digits,
    };
  }

  /* ---------------------------- helpers --------------------------- */

  /*
   * X1_REMAINING: money is stored with 4 decimals but SHOWN with the decimals
   * of the restaurant currency (JOD / KWD / BHD / OMR = 3, most others 2).
   * New top-ups / adjustments must not carry more decimals than the currency.
   */
  async decimals(): Promise<number> {
    if (this.decimalsCache && Date.now() - this.decimalsCache.at < 60_000) {
      return this.decimalsCache.value;
    }

    let value = 3;

    try {
      const row = await this.db()('restaurant_profile')
        .withSchema(APP)
        .select('currency_code')
        .first<{ currency_code: string | null } | undefined>();

      if (row?.currency_code) {
        const digits = new Intl.NumberFormat('en', {
          style: 'currency',
          currency: row.currency_code,
        }).resolvedOptions().maximumFractionDigits;

        value = Math.min(4, digits ?? 3);
      }
    } catch {
      value = 3;
    }

    this.decimalsCache = { value, at: Date.now() };

    return value;
  }

  private assertPrecision(amount: Decimal, digits: number): void {
    if (amount.decimalPlaces() > digits) {
      throw new UnprocessableEntityException({
        code: 'CRM_WALLET_AMOUNT_PRECISION',
        message: `The amount allows at most ${String(digits)} decimals in the restaurant currency.`,
        currency_decimals: digits,
      });
    }
  }

  private present(row: WalletTxRow, digits: number): WalletTxRow {
    return {
      ...row,
      amount: new Decimal(row.amount).toFixed(digits),
      balance_after: new Decimal(row.balance_after).toFixed(digits),
      funding: row.funding
        ? row.funding.map((part) => ({
            branch_id: part.branch_id,
            amount: new Decimal(part.amount).toFixed(digits),
          }))
        : row.funding,
    };
  }

  private async requireCustomer(
    db: Knex | Knex.Transaction,
    customerId: string,
    forWrite: boolean,
  ): Promise<CustomerLite> {
    const row = await db('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<CustomerLite[]>('id', 'anonymized_at', 'merged_into')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    if (forWrite && (row.anonymized_at || row.merged_into)) {
      throw new ConflictException({
        code: 'CRM_CUSTOMER_INACTIVE',
        message: 'This customer file is anonymized or merged.',
      });
    }

    return row;
  }

  private async existingByKey(
    trx: Knex.Transaction,
    key: string,
    customerId: string,
    txType: string,
    amount: Decimal,
  ): Promise<WalletTxRow | null> {
    const found = await trx('crm_wallet_transactions')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .select<WalletTxRow[]>('*')
      .first();

    if (!found) return null;

    if (
      found.customer_id !== customerId ||
      found.tx_type !== txType ||
      !new Decimal(found.amount).abs().eq(amount)
    ) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'This Idempotency-Key was used for a different operation.',
      });
    }

    return found;
  }

  /* locks the wallet row (creating it on first use) */
  private async lockWallet(
    trx: Knex.Transaction,
    customerId: string,
  ): Promise<Decimal> {
    await trx.raw(
      `INSERT INTO ${APP}.crm_wallets (customer_id) VALUES (?)
       ON CONFLICT (customer_id) DO NOTHING`,
      [customerId],
    );
    const row = await trx('crm_wallets')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .forUpdate()
      .select<{ balance: string }[]>('balance')
      .first();

    return new Decimal(row?.balance ?? 0);
  }

  private async setBalance(
    trx: Knex.Transaction,
    customerId: string,
    balance: Decimal,
  ): Promise<void> {
    await trx('crm_wallets')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .update({ balance: balance.toFixed(4), updated_at: trx.fn.now() });
  }

  private async addFunding(
    trx: Knex.Transaction,
    customerId: string,
    branchId: string,
    delta: Decimal,
  ): Promise<void> {
    if (delta.isNegative()) {
      /* an upsert would trip the balance check on the proposed row */
      const result: { rowCount?: number } = await trx.raw(
        `UPDATE ${APP}.crm_wallet_funding
            SET balance = balance + ?
          WHERE customer_id = ? AND branch_id = ?`,
        [delta.toFixed(4), customerId, branchId],
      );

      if (!result.rowCount) {
        throw new UnprocessableEntityException({
          code: 'CRM_WALLET_INSUFFICIENT',
          message: 'The wallet has no funds from this branch.',
        });
      }

      return;
    }

    await trx.raw(
      `INSERT INTO ${APP}.crm_wallet_funding (customer_id, branch_id, balance)
       VALUES (?, ?, ?)
       ON CONFLICT (customer_id, branch_id)
       DO UPDATE SET balance = ${APP}.crm_wallet_funding.balance + EXCLUDED.balance`,
      [customerId, branchId, delta.toFixed(4)],
    );
  }

  private async account(
    trx: Knex.Transaction,
    key: MappingKey,
    branchId: string,
  ): Promise<string> {
    return this.mappings.resolveAccountId(key, branchId, trx);
  }

  /* ------------------------------ top-up -------------------------- */

  async topup(
    customerId: string,
    dto: WalletTopupDto,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<WalletTxRow> {
    assertBranchInScope(scope, dto.branch_id);

    const amount = new Decimal(dto.amount);

    if (amount.lte(0)) {
      throw new UnprocessableEntityException({
        code: 'CRM_WALLET_AMOUNT_INVALID',
        message: 'The amount must be greater than zero.',
      });
    }

    const digits = await this.decimals();

    this.assertPrecision(amount, digits);

    return this.db().transaction(async (trx) => {
      await this.requireCustomer(trx, customerId, true);

      const again = await this.existingByKey(
        trx,
        idempotencyKey,
        customerId,
        'topup',
        amount,
      );

      if (again) return this.present(again, digits);

      let cashSessionId: string | null = null;

      if (dto.method === 'cash') {
        if (!dto.terminal_id) {
          throw new UnprocessableEntityException({
            code: 'CRM_WALLET_TERMINAL_REQUIRED',
            message:
              'A cash top-up goes through a terminal with an open cash session.',
          });
        }

        const session = await trx('ses_cash_sessions as cs')
          .withSchema(APP)
          .join('ses_shifts as s', 's.id', 'cs.shift_id')
          .where({
            'cs.terminal_id': dto.terminal_id,
            'cs.status': 'open',
            's.status': 'open',
            's.branch_id': dto.branch_id,
          })
          .select<{ id: string }[]>('cs.id')
          .first();

        if (!session) {
          throw new ConflictException({
            code: 'POS_NO_OPEN_SHIFT',
            message: 'Open a work period and cash session on this terminal.',
          });
        }

        cashSessionId = session.id;
      }

      const balance = await this.lockWallet(trx, customerId);
      const next = balance.plus(amount);
      const txId = (
        await trx.raw<{ rows: { id: string }[] }>(
          'SELECT gen_random_uuid() AS id',
        )
      ).rows[0].id;
      const today = (
        await trx.raw<{ rows: { d: string }[] }>(
          'SELECT now()::date::text AS d',
        )
      ).rows[0].d;
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: today,
          entry_type: 'receipt',
          description: `Wallet top-up ${customerId}`,
          source_module: 'crm',
          source_event_id: `wallet:${txId}`,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: await this.account(
                trx,
                TOPUP_TENDER[dto.method],
                dto.branch_id,
              ),
              branch_id: dto.branch_id,
              debit: amount.toFixed(4),
              description: 'Wallet top-up',
            },
            {
              account_id: await this.account(
                trx,
                'customer_deposits',
                dto.branch_id,
              ),
              branch_id: dto.branch_id,
              credit: amount.toFixed(4),
              description: 'Wallet top-up',
            },
          ],
        },
        user.claims.sub,
      );

      await this.setBalance(trx, customerId, next);
      await this.addFunding(trx, customerId, dto.branch_id, amount);

      const [row] = await trx('crm_wallet_transactions')
        .withSchema(APP)
        .insert({
          id: txId,
          customer_id: customerId,
          tx_type: 'topup',
          amount: amount.toFixed(4),
          balance_after: next.toFixed(4),
          branch_id: dto.branch_id,
          method: dto.method,
          funding: JSON.stringify([
            { branch_id: dto.branch_id, amount: amount.toFixed(4) },
          ]),
          reference_type: dto.reference ? 'external_reference' : null,
          idempotency_key: idempotencyKey,
          reason: dto.reference ?? null,
          journal_entry_id: entry.id,
          cash_session_id: cashSessionId,
          created_by: user.claims.sub,
        })
        .returning<WalletTxRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_wallet',
          entityId: row.id,
          eventType: 'wallet_topup',
          after: {
            amount: row.amount,
            method: dto.method,
            branch: dto.branch_id,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return this.present(row, digits);
    });
  }

  /* ------------------------ manual adjustment --------------------- */

  async adjust(
    customerId: string,
    dto: WalletAdjustDto,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<WalletTxRow> {
    assertBranchInScope(scope, dto.branch_id);

    const amount = new Decimal(dto.amount);

    if (amount.lte(0)) {
      throw new UnprocessableEntityException({
        code: 'CRM_WALLET_AMOUNT_INVALID',
        message: 'The amount must be greater than zero.',
      });
    }

    const txType = dto.direction === 'in' ? 'adjust_in' : 'adjust_out';
    const digits = await this.decimals();

    this.assertPrecision(amount, digits);

    return this.db().transaction(async (trx) => {
      await this.requireCustomer(trx, customerId, true);

      const again = await this.existingByKey(
        trx,
        idempotencyKey,
        customerId,
        txType,
        amount,
      );

      if (again) return this.present(again, digits);

      const balance = await this.lockWallet(trx, customerId);

      if (dto.direction === 'out') {
        const fundingRow = await trx('crm_wallet_funding')
          .withSchema(APP)
          .where({ customer_id: customerId, branch_id: dto.branch_id })
          .forUpdate()
          .select<{ balance: string }[]>('balance')
          .first();

        if (
          balance.lt(amount) ||
          new Decimal(fundingRow?.balance ?? 0).lt(amount)
        ) {
          throw new UnprocessableEntityException({
            code: 'CRM_WALLET_INSUFFICIENT',
            message:
              'The wallet (or this branch’s part of it) has less than the amount to remove.',
            balance: balance.toFixed(4),
          });
        }
      }

      const next =
        dto.direction === 'in' ? balance.plus(amount) : balance.minus(amount);
      const txId = (
        await trx.raw<{ rows: { id: string }[] }>(
          'SELECT gen_random_uuid() AS id',
        )
      ).rows[0].id;
      const today = (
        await trx.raw<{ rows: { d: string }[] }>(
          'SELECT now()::date::text AS d',
        )
      ).rows[0].d;
      const deposits = await this.account(
        trx,
        'customer_deposits',
        dto.branch_id,
      );
      const counter = await this.account(
        trx,
        'discount_promotions',
        dto.branch_id,
      );
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: today,
          entry_type: 'receipt',
          description: `Wallet adjustment ${dto.direction}`,
          source_module: 'crm',
          source_event_id: `wallet:${txId}`,
          amounts_in: 'branch_currency',
          lines:
            dto.direction === 'in'
              ? [
                  {
                    account_id: counter,
                    branch_id: dto.branch_id,
                    debit: amount.toFixed(4),
                    description: dto.reason,
                  },
                  {
                    account_id: deposits,
                    branch_id: dto.branch_id,
                    credit: amount.toFixed(4),
                    description: dto.reason,
                  },
                ]
              : [
                  {
                    account_id: deposits,
                    branch_id: dto.branch_id,
                    debit: amount.toFixed(4),
                    description: dto.reason,
                  },
                  {
                    account_id: counter,
                    branch_id: dto.branch_id,
                    credit: amount.toFixed(4),
                    description: dto.reason,
                  },
                ],
        },
        user.claims.sub,
      );

      await this.setBalance(trx, customerId, next);
      await this.addFunding(
        trx,
        customerId,
        dto.branch_id,
        dto.direction === 'in' ? amount : amount.negated(),
      );

      const [row] = await trx('crm_wallet_transactions')
        .withSchema(APP)
        .insert({
          id: txId,
          customer_id: customerId,
          tx_type: txType,
          amount: (dto.direction === 'in' ? amount : amount.negated()).toFixed(
            4,
          ),
          balance_after: next.toFixed(4),
          branch_id: dto.branch_id,
          funding: JSON.stringify([
            {
              branch_id: dto.branch_id,
              amount: (dto.direction === 'in'
                ? amount
                : amount.negated()
              ).toFixed(4),
            },
          ]),
          idempotency_key: idempotencyKey,
          reason: dto.reason,
          journal_entry_id: entry.id,
          created_by: user.claims.sub,
        })
        .returning<WalletTxRow[]>('*');

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_wallet',
          entityId: row.id,
          eventType: 'wallet_adjusted',
          after: {
            direction: dto.direction,
            amount: dto.amount,
            reason: dto.reason,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return this.present(row, digits);
    });
  }

  /* ----------------------- used by POS payments -------------------- */

  /*
   * Takes money from the wallet for a POS payment, inside the payment's
   * transaction. Own branch's funding is used first, then the others
   * (largest first). The journal is posted later with the sale, from the
   * returned breakdown.
   */
  async spend(
    trx: Knex.Transaction,
    input: {
      customer_id: string;
      amount: Decimal;
      branch_id: string;
      reference_id: string;
      idempotency_key: string;
      user_id: string;
    },
  ): Promise<FundingPart[]> {
    await this.requireCustomer(trx, input.customer_id, true);

    const again = await this.existingByKey(
      trx,
      input.idempotency_key,
      input.customer_id,
      'spend',
      input.amount,
    );

    if (again) return again.funding ?? [];

    const balance = await this.lockWallet(trx, input.customer_id);

    if (balance.lt(input.amount)) {
      throw new UnprocessableEntityException({
        code: 'CRM_WALLET_INSUFFICIENT',
        message: 'The wallet balance is less than the amount.',
        balance: balance.toFixed(4),
      });
    }

    const rows = await trx('crm_wallet_funding')
      .withSchema(APP)
      .where({ customer_id: input.customer_id })
      .andWhere('balance', '>', 0)
      .forUpdate()
      .select<{ branch_id: string; balance: string }[]>('branch_id', 'balance');

    rows.sort((a, b) => {
      if (a.branch_id === input.branch_id) return -1;
      if (b.branch_id === input.branch_id) return 1;
      return new Decimal(b.balance).comparedTo(a.balance);
    });

    let left = input.amount;
    const parts: FundingPart[] = [];

    for (const row of rows) {
      if (left.lte(0)) break;

      const take = Decimal.min(left, row.balance);

      parts.push({ branch_id: row.branch_id, amount: take.toFixed(4) });
      await this.addFunding(
        trx,
        input.customer_id,
        row.branch_id,
        take.negated(),
      );
      left = left.minus(take);
    }

    if (left.gt(0)) {
      /* the per-branch funding and the balance must always agree */
      throw new UnprocessableEntityException({
        code: 'CRM_WALLET_INSUFFICIENT',
        message: 'The wallet balance is less than the amount.',
      });
    }

    const next = balance.minus(input.amount);

    await this.setBalance(trx, input.customer_id, next);
    await trx('crm_wallet_transactions')
      .withSchema(APP)
      .insert({
        customer_id: input.customer_id,
        tx_type: 'spend',
        amount: input.amount.negated().toFixed(4),
        balance_after: next.toFixed(4),
        branch_id: input.branch_id,
        method: 'pos',
        funding: JSON.stringify(parts),
        reference_type: 'pos_payment',
        reference_id: input.reference_id,
        idempotency_key: input.idempotency_key,
        created_by: input.user_id,
      });

    return parts;
  }

  /* puts a POS spend back (payment reversed before the invoice) */
  async restoreSpend(
    trx: Knex.Transaction,
    input: { payment_id: string; user_id: string; reason: string },
  ): Promise<void> {
    const spend = await trx('crm_wallet_transactions')
      .withSchema(APP)
      .where({ reference_type: 'pos_payment', reference_id: input.payment_id })
      .andWhere({ tx_type: 'spend' })
      .select<WalletTxRow[]>('*')
      .first();

    if (!spend) return;

    const key = `reversal:${spend.id}`;
    const done = await trx('crm_wallet_transactions')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .select<{ id: string }[]>('id')
      .first();

    if (done) return;

    const balance = await this.lockWallet(trx, spend.customer_id);
    const amount = new Decimal(spend.amount).abs();
    const next = balance.plus(amount);

    for (const part of spend.funding ?? []) {
      await this.addFunding(
        trx,
        spend.customer_id,
        part.branch_id,
        new Decimal(part.amount),
      );
    }

    await this.setBalance(trx, spend.customer_id, next);
    await trx('crm_wallet_transactions')
      .withSchema(APP)
      .insert({
        customer_id: spend.customer_id,
        tx_type: 'reversal',
        amount: amount.toFixed(4),
        balance_after: next.toFixed(4),
        branch_id: spend.branch_id,
        funding: JSON.stringify(spend.funding ?? []),
        reference_type: 'pos_payment',
        reference_id: input.payment_id,
        idempotency_key: key,
        reason: input.reason,
        reverses_id: spend.id,
        created_by: input.user_id,
      });
  }

  /* a refund to the wallet: stored value is created again at the selling branch */
  async refund(
    trx: Knex.Transaction,
    input: {
      customer_id: string;
      amount: Decimal;
      branch_id: string;
      reference_id: string;
      idempotency_key: string;
      user_id: string;
    },
  ): Promise<void> {
    await this.requireCustomer(trx, input.customer_id, true);

    const again = await this.existingByKey(
      trx,
      input.idempotency_key,
      input.customer_id,
      'refund',
      input.amount,
    );

    if (again) return;

    const balance = await this.lockWallet(trx, input.customer_id);
    const next = balance.plus(input.amount);

    await this.addFunding(
      trx,
      input.customer_id,
      input.branch_id,
      input.amount,
    );
    await this.setBalance(trx, input.customer_id, next);
    await trx('crm_wallet_transactions')
      .withSchema(APP)
      .insert({
        customer_id: input.customer_id,
        tx_type: 'refund',
        amount: input.amount.toFixed(4),
        balance_after: next.toFixed(4),
        branch_id: input.branch_id,
        method: 'pos',
        funding: JSON.stringify([
          { branch_id: input.branch_id, amount: input.amount.toFixed(4) },
        ]),
        reference_type: 'pos_refund',
        reference_id: input.reference_id,
        idempotency_key: input.idempotency_key,
        created_by: input.user_id,
      });
  }
}
