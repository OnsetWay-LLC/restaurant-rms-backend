import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type {
  BankAccountRow,
  BankAccountView,
  GatewayAccountRow,
  Paginated,
} from '../banking.types';
import {
  APP,
  BankingSupportService,
  isUniqueViolation,
} from '../common/bnk-support.service';
import type {
  CreateBankAccountDto,
  CreateGatewayAccountDto,
  DeactivateBankAccountDto,
  ListBankAccountsQueryDto,
  UpdateBankAccountDto,
  UpdateGatewayAccountDto,
} from '../dto/banking.dto';

const VIEW = 'bnk.bank_account.view';
const CONFIGURE = 'bnk.bank_account.configure';

const IBAN_RULES: Record<string, { length: number; pattern: RegExp }> = {
  JO: { length: 30, pattern: /^JO\d{2}[A-Z]{4}\d{22}$/ },
  SA: { length: 24, pattern: /^SA\d{2}\d{2}[A-Z0-9]{18}$/ },
};

/* null = valid; otherwise the reason */
export function ibanError(raw: string): string | null {
  const iban = raw.replace(/\s+/g, '').toUpperCase();

  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) {
    return 'The IBAN format is not valid.';
  }

  const rule = IBAN_RULES[iban.slice(0, 2)];

  if (rule && (iban.length !== rule.length || !rule.pattern.test(iban))) {
    return `The ${iban.slice(0, 2)} IBAN must be ${rule.length} characters in the national format.`;
  }

  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;

  for (const char of rearranged) {
    const digits = /[A-Z]/.test(char) ? String(char.charCodeAt(0) - 55) : char;

    for (const digit of digits) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }

  return remainder === 1 ? null : 'The IBAN check digits are not valid.';
}

function cleanIban(value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;

  const error = ibanError(value);

  if (error) {
    throw new BadRequestException({
      code: 'BNK_IBAN_INVALID',
      message: error,
      field: 'iban',
    });
  }

  return value.replace(/\s+/g, '').toUpperCase();
}

/*
 * FR-BNK-001 + FR-BNK-002 - bank accounts (each linked to a postable
 * cash / bank GL account) and the payment-gateway mapping.
 */
@Injectable()
export class BankAccountsService {
  constructor(private readonly support: BankingSupportService) {}

  /* ------------------------- bank accounts ------------------------- */

  async create(
    dto: CreateBankAccountDto,
    user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    const db = this.support.db();
    const gl = await this.support.requireAccount(db, dto.gl_account_id, {
      types: ['asset'],
      label: 'The GL account',
    });

    await this.support.assertWrite(user, CONFIGURE, gl.book_branch_id);

    const iban = cleanIban(dto.iban);

    await this.assertOptionalAccounts(db, gl.book_branch_id, dto);
    await this.assertNoDuplicate(db, dto.bank_name, dto.account_number, gl.id);

    try {
      const [row] = await db('bnk_bank_accounts')
        .withSchema(APP)
        .insert({
          branch_id: gl.book_branch_id,
          bank_name: dto.bank_name.trim(),
          account_name: dto.account_name?.trim() || null,
          account_number: dto.account_number.trim(),
          iban,
          swift_bic: dto.swift_bic?.toUpperCase() ?? null,
          currency_code: dto.currency_code.toUpperCase(),
          gl_account_id: gl.id,
          fee_account_id: dto.fee_account_id ?? null,
          interest_account_id: dto.interest_account_id ?? null,
          cheques_payable_account_id: dto.cheques_payable_account_id ?? null,
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await this.support.event(
        db,
        'bnk_bank_account',
        row.id,
        'bank_account.created',
        user.claims.sub,
        {
          gl_account_id: gl.id,
        },
      );

      return await this.reload(row.id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'BNK_BANK_ACCOUNT_DUPLICATE',
          message: 'This bank account (or GL account) is already registered.',
        });
      }

      throw error;
    }
  }

  async update(
    id: string,
    dto: UpdateBankAccountDto,
    user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    const db = this.support.db();
    const bank = await this.support.findBank(db, id);

    await this.support.assertWrite(user, CONFIGURE, bank.branch_id);
    await this.assertOptionalAccounts(db, bank.branch_id, dto);

    const patch: Record<string, unknown> = { updated_at: db.fn.now() };

    if (dto.bank_name !== undefined) patch.bank_name = dto.bank_name.trim();
    if (dto.account_name !== undefined)
      patch.account_name = dto.account_name.trim() || null;
    if (dto.account_number !== undefined)
      patch.account_number = dto.account_number.trim();
    if (dto.iban !== undefined) patch.iban = cleanIban(dto.iban);
    if (dto.swift_bic !== undefined)
      patch.swift_bic = dto.swift_bic.toUpperCase();
    if (dto.fee_account_id !== undefined)
      patch.fee_account_id = dto.fee_account_id;
    if (dto.interest_account_id !== undefined)
      patch.interest_account_id = dto.interest_account_id;
    if (dto.cheques_payable_account_id !== undefined) {
      patch.cheques_payable_account_id = dto.cheques_payable_account_id;
    }

    try {
      await db('bnk_bank_accounts').withSchema(APP).where({ id }).update(patch);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'BNK_BANK_ACCOUNT_DUPLICATE',
          message:
            'Another bank account has this bank name and account number.',
        });
      }

      throw error;
    }

    await this.support.event(
      db,
      'bnk_bank_account',
      id,
      'bank_account.updated',
      user.claims.sub,
      {
        fields: Object.keys(dto),
      },
    );

    return this.reload(id);
  }

  /*
   * BR-BNK-08 - a bank account with unreconciled items is closed only
   * after the caller confirms the number of pending items.
   */
  async deactivate(
    id: string,
    dto: DeactivateBankAccountDto,
    user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    const db = this.support.db();
    const bank = await this.support.findBank(db, id);

    await this.support.assertWrite(user, CONFIGURE, bank.branch_id);

    if (!bank.is_active) {
      throw new ConflictException({
        code: 'BNK_BANK_ACCOUNT_INACTIVE',
        message: 'The bank account is already closed.',
      });
    }

    const pending = await this.pendingItems(db, id);

    if (pending > 0 && dto.confirm_pending_items !== pending) {
      throw new ConflictException({
        code: 'BNK_PENDING_ITEMS',
        message: `The bank account has ${pending} unreconciled item(s). Send confirm_pending_items=${pending} to close it anyway.`,
        pending_items: pending,
      });
    }

    await db.transaction(async (trx) => {
      await trx('bnk_bank_accounts').withSchema(APP).where({ id }).update({
        is_active: false,
        deactivated_at: trx.fn.now(),
        deactivated_by: user.claims.sub,
        updated_at: trx.fn.now(),
      });
      await trx('bnk_gateway_accounts')
        .withSchema(APP)
        .where({ bank_account_id: id, is_active: true })
        .update({ is_active: false, updated_at: trx.fn.now() });
      await this.support.event(
        trx,
        'bnk_bank_account',
        id,
        'bank_account.deactivated',
        user.claims.sub,
        {
          pending_items: pending,
          reason: dto.reason ?? null,
        },
      );
    });

    return this.reload(id);
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<BankAccountView> {
    const bank = await this.support.findBank(this.support.db(), id);

    await this.support.assertRead(user, VIEW, bank.branch_id);

    return this.view(bank);
  }

  async list(
    query: ListBankAccountsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<BankAccountView>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('bnk_bank_accounts')
      .withSchema(APP)
      .whereIn('branch_id', readable);

    if (query.is_active)
      base.andWhere({ is_active: query.is_active === 'true' });

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const rows = await base
      .clone()
      .select<BankAccountRow[]>('*')
      .orderBy('bank_name')
      .orderBy('account_number')
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: await Promise.all(rows.map((row) => this.view(row))),
      total: Number(count),
      page,
      limit,
    };
  }

  /* ----------------------- payment gateways ------------------------ */

  async createGateway(
    dto: CreateGatewayAccountDto,
    user: AuthenticatedUserContext,
  ): Promise<GatewayAccountRow> {
    const db = this.support.db();
    const bank = await this.support.findBank(db, dto.bank_account_id);

    await this.support.assertWrite(user, CONFIGURE, bank.branch_id);
    this.support.assertBankActive(bank);

    try {
      const [row] = await db('bnk_gateway_accounts')
        .withSchema(APP)
        .insert({
          gateway_code: dto.gateway_code,
          name: dto.name.trim(),
          payment_method_code: dto.payment_method_code ?? null,
          bank_account_id: bank.id,
          statement_keyword: dto.statement_keyword?.trim() || null,
          settlement_days: dto.settlement_days ?? 3,
          created_by: user.claims.sub,
        })
        .returning<GatewayAccountRow[]>('*');

      await this.support.event(
        db,
        'bnk_gateway_account',
        row.id,
        'gateway.created',
        user.claims.sub,
        {
          bank_account_id: bank.id,
        },
      );

      return row;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'BNK_GATEWAY_ALREADY_MAPPED',
          message:
            'This payment channel is already mapped to an active bank account.',
        });
      }

      throw error;
    }
  }

  async updateGateway(
    id: string,
    dto: UpdateGatewayAccountDto,
    user: AuthenticatedUserContext,
  ): Promise<GatewayAccountRow> {
    const db = this.support.db();
    const gateway = await this.requireGateway(db, id);
    const current = await this.support.findBank(db, gateway.bank_account_id);

    await this.support.assertWrite(user, CONFIGURE, current.branch_id);

    const patch: Record<string, unknown> = { updated_at: db.fn.now() };

    if (
      dto.bank_account_id !== undefined &&
      dto.bank_account_id !== gateway.bank_account_id
    ) {
      const target = await this.support.findBank(db, dto.bank_account_id);

      await this.support.assertWrite(user, CONFIGURE, target.branch_id);
      this.support.assertBankActive(target);
      patch.bank_account_id = target.id;
    }

    if (dto.is_active === true && gateway.is_active === false) {
      const bank = await this.support.findBank(
        db,
        (patch.bank_account_id as string | undefined) ??
          gateway.bank_account_id,
      );

      this.support.assertBankActive(bank);
    }

    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.payment_method_code !== undefined)
      patch.payment_method_code = dto.payment_method_code;
    if (dto.statement_keyword !== undefined)
      patch.statement_keyword = dto.statement_keyword.trim() || null;
    if (dto.settlement_days !== undefined)
      patch.settlement_days = dto.settlement_days;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    try {
      const [row] = await db('bnk_gateway_accounts')
        .withSchema(APP)
        .where({ id })
        .update(patch)
        .returning<GatewayAccountRow[]>('*');

      await this.support.event(
        db,
        'bnk_gateway_account',
        id,
        'gateway.updated',
        user.claims.sub,
        {
          fields: Object.keys(dto),
        },
      );

      return row;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'BNK_GATEWAY_ALREADY_MAPPED',
          message:
            'This payment channel is already mapped to an active bank account.',
        });
      }

      throw error;
    }
  }

  async listGateways(
    user: AuthenticatedUserContext,
    bankAccountId?: string,
  ): Promise<GatewayAccountRow[]> {
    const readable = await this.support.readableBooks(user, VIEW);
    const query = this.support
      .db()('bnk_gateway_accounts as g')
      .withSchema(APP)
      .join('bnk_bank_accounts as b', 'b.id', 'g.bank_account_id')
      .whereIn('b.branch_id', readable)
      .select<GatewayAccountRow[]>('g.*')
      .orderBy('g.gateway_code');

    if (bankAccountId) query.andWhere('g.bank_account_id', bankAccountId);

    return query;
  }

  /* ---------------------------- helpers ---------------------------- */

  private async requireGateway(
    db: Knex,
    id: string,
  ): Promise<GatewayAccountRow> {
    const row = await db('bnk_gateway_accounts')
      .withSchema(APP)
      .where({ id })
      .select<GatewayAccountRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_GATEWAY_NOT_FOUND',
        message: 'Payment gateway mapping was not found.',
      });
    }

    return row;
  }

  private async assertOptionalAccounts(
    db: Knex,
    bookId: string,
    dto: {
      fee_account_id?: string;
      interest_account_id?: string;
      cheques_payable_account_id?: string;
    },
  ): Promise<void> {
    if (dto.fee_account_id) {
      await this.support.requireAccount(db, dto.fee_account_id, {
        types: ['expense'],
        bookId,
        label: 'The bank fees account',
      });
    }

    if (dto.interest_account_id) {
      await this.support.requireAccount(db, dto.interest_account_id, {
        types: ['revenue'],
        bookId,
        label: 'The interest income account',
      });
    }

    if (dto.cheques_payable_account_id) {
      await this.support.requireAccount(db, dto.cheques_payable_account_id, {
        types: ['liability'],
        bookId,
        label: 'The cheques payable account',
      });
    }
  }

  private async assertNoDuplicate(
    db: Knex,
    bankName: string,
    accountNumber: string,
    glAccountId: string,
  ): Promise<void> {
    const same = await db('bnk_bank_accounts')
      .withSchema(APP)
      .whereRaw('lower(bank_name) = lower(?)', [bankName.trim()])
      .andWhere({ account_number: accountNumber.trim() })
      .select<{ id: string }[]>('id')
      .first();

    if (same) {
      throw new ConflictException({
        code: 'BNK_BANK_ACCOUNT_DUPLICATE',
        message: 'This bank account number is already registered for the bank.',
        existing_id: same.id,
      });
    }

    const linked = await db('bnk_bank_accounts')
      .withSchema(APP)
      .where({ gl_account_id: glAccountId, is_active: true })
      .select<{ id: string }[]>('id')
      .first();

    if (linked) {
      throw new ConflictException({
        code: 'BNK_GL_ACCOUNT_ALREADY_LINKED',
        message: 'The GL account is already linked to an active bank account.',
        existing_id: linked.id,
      });
    }
  }

  /* unmatched statement lines + draft deposits + pending issued cheques */
  async pendingItems(
    db: Knex | Knex.Transaction,
    bankAccountId: string,
  ): Promise<number> {
    const result = await db.raw<{ rows: { n: string }[] }>(
      `SELECT (
          (SELECT count(*) FROM ${APP}.bnk_statement_lines l
             JOIN ${APP}.bnk_statement_imports i ON i.id = l.import_id
            WHERE l.bank_account_id = ? AND l.match_status <> 'matched' AND i.voided_at IS NULL)
        + (SELECT count(*) FROM ${APP}.bnk_cash_deposits
            WHERE bank_account_id = ? AND status = 'draft')
        + (SELECT count(*) FROM ${APP}.chq_issued_cheques
            WHERE bank_account_id = ? AND status = 'pending')
       )::text AS n`,
      [bankAccountId, bankAccountId, bankAccountId],
    );

    return Number(result.rows[0]?.n ?? 0);
  }

  private async reload(id: string): Promise<BankAccountView> {
    return this.view(await this.support.findBank(this.support.db(), id));
  }

  private async view(bank: BankAccountRow): Promise<BankAccountView> {
    const db = this.support.db();
    const gl = await this.support.findAccount(db, bank.gl_account_id);

    return {
      ...bank,
      reconciled_through: bank.reconciled_through
        ? String(bank.reconciled_through).slice(0, 10)
        : null,
      gl_account_code: gl?.code ?? '',
      gl_account_name: gl?.name ?? '',
      pending_items: await this.pendingItems(db, bank.id),
    };
  }
}
