import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { SalAlertsService } from '../common/sal-alerts.service';
import { SalAuditService } from '../common/sal-audit.service';
import { conflict, notFound, unprocessable } from '../common/sal-errors';
import { SalIdempotencyService } from '../common/sal-idempotency.service';
import {
  addMonths,
  dec,
  isRealDate,
  s4,
  todayYmd,
  ymd,
} from '../common/sal-money';
import { SalNumbersService } from '../common/sal-numbers.service';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { SalCreditService } from '../customers/credit.service';
import { SAL_CTR_GATEWAY } from '../gateways/sal-gateways';
import type { CtrContractGateway } from '../gateways/sal-gateways';
import { SalInvoicesService } from '../invoices/invoices.service';
import type { InvoiceRow } from '../invoices/invoices.types';
import { APP, SERIES } from '../sales.constants';

import type {
  CreateContractDto,
  GenerateInvoiceDto,
  ListContractsQueryDto,
  MilestoneEventDto,
} from './contracts.dto';

export interface ContractRow {
  id: string;
  contract_no: string;
  branch_id: string;
  customer_id: string;
  external_operational_contract_id: string;
  ctr_verified: boolean;
  billing_schedule: string;
  billing_description: string | null;
  billing_amount: string | null;
  billing_day: number | null;
  tax_group_code: string | null;
  payment_terms_days: number;
  start_date: string;
  end_date: string | null;
  status: string;
  next_billing_date: string | null;
  last_billed_on: string | null;
  created_at: Date;
  created_by: string | null;
  updated_at: Date | null;
}

export interface MilestoneRow {
  id: string;
  contract_id: string;
  milestone_ref: string;
  description: string;
  amount: string;
  due_date: string | null;
  status: string;
  completed_at: Date | null;
  invoice_id: string | null;
}

export interface ContractView extends ContractRow {
  customer_name: string;
  milestones: MilestoneRow[];
  invoices: {
    id: string;
    invoice_no: string;
    status: string;
    billing_period: string | null;
  }[];
}

export interface BillingJobResult {
  billed: number;
  blocked: number;
  failed: number;
}

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === '23505';

/*
 * FR-SAL-007 — catering contract billing. The operational contract lives in
 * CTR; SAL keeps the billing side: schedule, milestones and the invoices
 * generated from them. Every invoice goes through the normal credit check.
 */
@Injectable()
export class ContractsService {
  private readonly logger = new Logger(ContractsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numbers: SalNumbersService,
    private readonly audit: SalAuditService,
    private readonly alerts: SalAlertsService,
    private readonly idem: SalIdempotencyService,
    private readonly credit: SalCreditService,
    private readonly invoices: SalInvoicesService,
    @Inject(SAL_CTR_GATEWAY) private readonly ctr: CtrContractGateway,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async get(id: string, scope: DataScope | null): Promise<ContractView> {
    const row = await this.require(this.db(), id);

    if (scope) assertBranchInScope(scope, row.branch_id);

    return this.view(row);
  }

  async list(
    query: ListContractsQueryDto,
    scope: DataScope,
  ): Promise<PageResult<ContractRow & { customer_name: string }>> {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_contracts as k')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'k.customer_id');

    applyBranchScope(base, 'k.branch_id', scope);

    if (query.customer_id) base.where('k.customer_id', query.customer_id);
    if (query.branch_id) base.where('k.branch_id', query.branch_id);
    if (query.status) base.where('k.status', query.status);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('k.id as count');
    const items = await base
      .clone()
      .select<(ContractRow & { customer_name: string })[]>(
        'k.*',
        'c.legal_name_ar as customer_name',
      )
      .orderBy('k.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreateContractDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ContractView> {
    assertBranchInScope(scope, dto.branch_id);

    for (const v of [dto.start_date, dto.end_date]) {
      if (v !== undefined && !isRealDate(v)) {
        throw unprocessable('INVALID_DATE', 'A date is not a real date.');
      }
    }

    if (dto.end_date && dto.end_date < dto.start_date) {
      throw unprocessable(
        'SAL_CONTRACT_DATES_INVALID',
        'end_date cannot be before start_date.',
      );
    }

    this.assertSchedule(dto);

    const customer = await this.credit.requireCustomer(
      this.db(),
      dto.customer_id,
    );

    this.credit.assertStatusAllowsSale(customer);

    const state = await this.ctr.stateOf(
      this.db(),
      dto.external_operational_contract_id,
    );

    if (state.state === 'not_found') {
      throw unprocessable(
        'SAL_CTR_CONTRACT_NOT_FOUND',
        'The operational contract was not found.',
      );
    }

    if (state.state === 'not_signed') {
      throw unprocessable(
        'SAL_CTR_CONTRACT_NOT_SIGNED',
        'The operational contract is not signed yet.',
      );
    }

    if (state.state === 'unknown' && !dto.ctr_verified) {
      throw unprocessable(
        'SAL_CTR_UNVERIFIED',
        'The contract system cannot be read; confirm with ctr_verified that the contract is signed.',
      );
    }

    const next =
      dto.billing_schedule === 'monthly_recurring'
        ? this.firstBillingDate(dto.start_date, dto.billing_day as number)
        : dto.billing_schedule === 'one_time'
          ? dto.start_date
          : null;
    const id = await this.db().transaction(async (trx) => {
      const no = await this.numbers.next(trx, {
        series: SERIES.contract.code,
        prefix: SERIES.contract.prefix,
        frequency: 'never',
        branchId: null,
        date: todayYmd(),
      });
      const [row] = await trx('sal_contracts')
        .withSchema(APP)
        .insert({
          contract_no: no,
          branch_id: dto.branch_id,
          customer_id: dto.customer_id,
          external_operational_contract_id:
            dto.external_operational_contract_id,
          ctr_verified: state.state === 'signed' ? true : !!dto.ctr_verified,
          billing_schedule: dto.billing_schedule,
          billing_description: dto.billing_description ?? null,
          billing_amount:
            dto.billing_amount === undefined ? null : s4(dto.billing_amount),
          billing_day: dto.billing_day ?? null,
          tax_group_code: dto.tax_group_code ?? null,
          payment_terms_days:
            dto.payment_terms_days ?? customer.payment_terms_days,
          start_date: dto.start_date,
          end_date: dto.end_date ?? null,
          next_billing_date: next,
          created_by: user.claims.sub,
        })
        .returning<ContractRow[]>('*');

      if (dto.milestones && dto.milestones.length > 0) {
        await trx('sal_contract_milestones')
          .withSchema(APP)
          .insert(
            dto.milestones.map((m) => ({
              contract_id: row.id,
              milestone_ref: m.milestone_ref,
              description: m.description,
              amount: s4(m.amount),
              due_date: m.due_date ?? null,
            })),
          );
      }

      await this.audit.record(
        {
          customerId: dto.customer_id,
          entityType: 'sal_contract',
          entityId: row.id,
          eventType: 'contract_registered',
          after: {
            contract_no: no,
            schedule: dto.billing_schedule,
            ctr_state: state.state,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row.id;
    });

    return this.get(id, null);
  }

  async setStatus(
    id: string,
    status: 'completed' | 'cancelled',
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ContractView> {
    const row = await this.require(this.db(), id);

    assertBranchInScope(scope, row.branch_id);

    if (row.status !== 'active') {
      throw conflict(
        'SAL_CONTRACT_STATUS_INVALID',
        `A ${row.status} contract cannot change.`,
        {
          status: row.status,
        },
      );
    }

    await this.db().transaction(async (trx) => {
      await trx('sal_contracts')
        .withSchema(APP)
        .where({ id })
        .update({ status, next_billing_date: null, updated_at: trx.fn.now() });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'sal_contract',
          entityId: id,
          eventType: `contract_${status}`,
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ------------------------ invoice generation -------------------- */

  async generateInvoice(
    id: string,
    dto: GenerateInvoiceDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{
    invoice_id: string;
    invoice_no: string;
    billing_period: string;
  }> {
    return this.idem.run(
      key,
      'sal.contract.generate',
      user.claims.sub,
      { id, dto },
      async () => {
        const contract = await this.require(this.db(), id);

        assertBranchInScope(scope, contract.branch_id);

        const invoice = await this.bill(contract, dto, user.claims.sub, false);

        return {
          invoice_id: invoice.id,
          invoice_no: invoice.invoice_no,
          billing_period: invoice.billing_period ?? '',
        };
      },
    );
  }

  /* CTR tells SAL a milestone was reached */
  async milestoneEvent(
    id: string,
    dto: MilestoneEventDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ milestone: MilestoneRow; invoice_id: string | null }> {
    const contract = await this.require(this.db(), id);

    assertBranchInScope(scope, contract.branch_id);

    const ms = await this.db()('sal_contract_milestones')
      .withSchema(APP)
      .where({ contract_id: id, milestone_ref: dto.milestone_ref })
      .select<MilestoneRow[]>('*')
      .first();

    if (!ms)
      throw notFound('SAL_MILESTONE_NOT_FOUND', 'Milestone was not found.');

    if (dto.event === 'blocked') {
      await this.db()('sal_contract_milestones')
        .withSchema(APP)
        .where({ id: ms.id, status: 'pending' })
        .update({ status: 'blocked' });

      return { milestone: await this.milestoneOf(ms.id), invoice_id: null };
    }

    if (ms.status === 'billed') {
      return { milestone: ms, invoice_id: ms.invoice_id };
    }

    await this.db()('sal_contract_milestones')
      .withSchema(APP)
      .where({ id: ms.id })
      .update({ completed_at: this.db().fn.now() });

    const invoice = await this.bill(
      contract,
      { milestone_id: ms.id },
      user.claims.sub,
      false,
    );

    return { milestone: await this.milestoneOf(ms.id), invoice_id: invoice.id };
  }

  /* the daily job: bill every monthly contract whose date came */
  async billDueContracts(): Promise<BillingJobResult> {
    const today = todayYmd();
    const due = await this.db()('sal_contracts')
      .withSchema(APP)
      .where({ status: 'active' })
      .whereIn('billing_schedule', ['monthly_recurring', 'one_time'])
      .andWhere('next_billing_date', '<=', today)
      .select<ContractRow[]>('*');
    const result: BillingJobResult = { billed: 0, blocked: 0, failed: 0 };

    for (const contract of due) {
      const period = (contract.next_billing_date as string).slice(0, 7);

      try {
        await this.bill(contract, { billing_period: period }, null, true);
        result.billed += 1;
      } catch (error: unknown) {
        if (error instanceof HttpException) {
          result.blocked += 1;
          await this.alerts.raise({
            alertType: 'contract_billing_blocked',
            severity: 'critical',
            customerId: contract.customer_id,
            branchId: contract.branch_id,
            refType: 'sal_contract',
            refId: contract.id,
            message: `Billing of contract ${contract.contract_no} for ${period} was blocked: ${error.message}`,
            dedupeKey: `contract-billing:${contract.id}:${period}`,
          });
        } else {
          result.failed += 1;
          this.logger.error(
            `Contract ${contract.contract_no} billing failed: ${error instanceof Error ? error.message : 'unknown'}`,
          );
        }
      }
    }

    return result;
  }

  /* ----------------------------- helpers -------------------------- */

  private async bill(
    contract: ContractRow,
    dto: GenerateInvoiceDto,
    userId: string | null,
    fromJob: boolean,
  ): Promise<InvoiceRow> {
    if (contract.status !== 'active') {
      throw conflict(
        'SAL_CONTRACT_STATUS_INVALID',
        `A ${contract.status} contract cannot be billed.`,
        {
          status: contract.status,
        },
      );
    }

    if (!contract.ctr_verified) {
      throw unprocessable(
        'SAL_CTR_UNVERIFIED',
        'The operational contract is not verified.',
      );
    }

    let description: string;
    let amount: string;
    let period: string;
    let milestoneId: string | null = null;
    let invoiceDate = todayYmd();

    if (contract.billing_schedule === 'milestone') {
      if (!dto.milestone_id) {
        throw unprocessable(
          'SAL_MILESTONE_REQUIRED',
          'Choose the milestone to bill.',
        );
      }

      const ms = await this.db()('sal_contract_milestones')
        .withSchema(APP)
        .where({ id: dto.milestone_id, contract_id: contract.id })
        .select<MilestoneRow[]>('*')
        .first();

      if (!ms)
        throw notFound('SAL_MILESTONE_NOT_FOUND', 'Milestone was not found.');

      if (ms.status === 'billed') {
        throw conflict(
          'SAL_MILESTONE_BILLED',
          'This milestone was already billed.',
        );
      }

      milestoneId = ms.id;
      description = ms.description;
      amount = ms.amount;
      period = `MS-${ms.id.slice(0, 7)}`;
    } else {
      if (!contract.billing_amount) {
        throw unprocessable(
          'SAL_CONTRACT_AMOUNT_MISSING',
          'The contract has no billing amount.',
        );
      }

      amount = contract.billing_amount;

      if (contract.billing_schedule === 'one_time') {
        period = 'ONE-TIME';
        description =
          contract.billing_description ?? `Contract ${contract.contract_no}`;
      } else {
        period =
          dto.billing_period ??
          (contract.next_billing_date ?? todayYmd()).slice(0, 7);

        if (period < contract.start_date.slice(0, 7)) {
          throw unprocessable(
            'SAL_CONTRACT_PERIOD_INVALID',
            'The period is before the contract start.',
          );
        }

        if (contract.end_date && period > contract.end_date.slice(0, 7)) {
          throw unprocessable(
            'SAL_CONTRACT_PERIOD_INVALID',
            'The period is after the contract end.',
          );
        }

        description = `${contract.billing_description ?? `Contract ${contract.contract_no}`} ${period}`;
        invoiceDate =
          fromJob && contract.next_billing_date
            ? contract.next_billing_date
            : todayYmd();
      }
    }

    let invoice: InvoiceRow;

    try {
      invoice = await this.invoices.createDraft(
        {
          customerId: contract.customer_id,
          branchId: contract.branch_id,
          invoiceDate,
          dueDays: contract.payment_terms_days,
          sourceContractId: contract.id,
          billingPeriod: period,
          notes: `Contract ${contract.contract_no}`,
          lines: [
            {
              description: description.slice(0, 300),
              qty: 1,
              unit_price: amount,
              tax_group_code: contract.tax_group_code ?? undefined,
            },
          ],
        },
        userId,
      );
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        throw conflict(
          'SAL_CONTRACT_PERIOD_BILLED',
          `The period ${period} was already billed.`,
        );
      }

      throw error;
    }

    await this.db().transaction(async (trx) => {
      if (milestoneId) {
        await trx('sal_contract_milestones')
          .withSchema(APP)
          .where({ id: milestoneId })
          .update({
            status: 'billed',
            invoice_id: invoice.id,
            completed_at: trx.fn.now(),
          });
      } else if (contract.billing_schedule === 'monthly_recurring') {
        const nextDue = addMonths(
          ymd(contract.next_billing_date ?? invoiceDate),
          1,
        );
        const ended =
          !!contract.end_date &&
          nextDue.slice(0, 7) > contract.end_date.slice(0, 7);

        await trx('sal_contracts')
          .withSchema(APP)
          .where({ id: contract.id })
          .update({
            last_billed_on: invoiceDate,
            next_billing_date: ended ? null : nextDue,
            status: ended ? 'completed' : 'active',
            updated_at: trx.fn.now(),
          });
      } else if (contract.billing_schedule === 'one_time') {
        await trx('sal_contracts')
          .withSchema(APP)
          .where({ id: contract.id })
          .update({
            last_billed_on: invoiceDate,
            next_billing_date: null,
            status: 'completed',
            updated_at: trx.fn.now(),
          });
      }

      if (contract.billing_schedule === 'milestone') {
        const left = await trx('sal_contract_milestones')
          .withSchema(APP)
          .where({ contract_id: contract.id })
          .whereNot({ status: 'billed' })
          .select<{ id: string }[]>('id')
          .first();

        if (!left) {
          await trx('sal_contracts')
            .withSchema(APP)
            .where({ id: contract.id })
            .update({ status: 'completed', updated_at: trx.fn.now() });
        }
      }

      await this.audit.record(
        {
          customerId: contract.customer_id,
          entityType: 'sal_contract',
          entityId: contract.id,
          eventType: 'contract_invoice_generated',
          after: {
            invoice_no: invoice.invoice_no,
            period,
            amount: s4(dec(amount)),
          },
          actorUserId: userId,
        },
        trx,
      );
    });

    return invoice;
  }

  private assertSchedule(dto: CreateContractDto): void {
    if (dto.billing_schedule === 'monthly_recurring') {
      if (!dto.billing_amount || !dto.billing_day) {
        throw unprocessable(
          'SAL_CONTRACT_SCHEDULE_INVALID',
          'A monthly contract needs billing_amount and billing_day.',
        );
      }
    } else if (dto.billing_schedule === 'one_time') {
      if (!dto.billing_amount) {
        throw unprocessable(
          'SAL_CONTRACT_SCHEDULE_INVALID',
          'A one-time contract needs billing_amount.',
        );
      }
    } else {
      if (!dto.milestones || dto.milestones.length === 0) {
        throw unprocessable(
          'SAL_CONTRACT_SCHEDULE_INVALID',
          'A milestone contract needs milestones.',
        );
      }

      const refs = new Set(dto.milestones.map((m) => m.milestone_ref));

      if (refs.size !== dto.milestones.length) {
        throw unprocessable(
          'SAL_MILESTONE_DUPLICATE',
          'A milestone reference appears twice.',
        );
      }
    }
  }

  private firstBillingDate(start: string, day: number): string {
    const candidate = `${start.slice(0, 8)}${String(day).padStart(2, '0')}`;

    return candidate < start ? addMonths(candidate, 1) : candidate;
  }

  private async milestoneOf(id: string): Promise<MilestoneRow> {
    const row = await this.db()('sal_contract_milestones')
      .withSchema(APP)
      .where({ id })
      .select<MilestoneRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_MILESTONE_NOT_FOUND', 'Milestone was not found.');

    return row;
  }

  async require(db: Knex | Knex.Transaction, id: string): Promise<ContractRow> {
    const row = await db('sal_contracts')
      .withSchema(APP)
      .where({ id })
      .select<ContractRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_CONTRACT_NOT_FOUND', 'Contract was not found.');

    return row;
  }

  private async view(row: ContractRow): Promise<ContractView> {
    const db = this.db();
    const [customer, milestones, invoices] = await Promise.all([
      db('sal_customers')
        .withSchema(APP)
        .where({ id: row.customer_id })
        .select<{ legal_name_ar: string }[]>('legal_name_ar')
        .first(),
      db('sal_contract_milestones')
        .withSchema(APP)
        .where({ contract_id: row.id })
        .orderBy('milestone_ref', 'asc')
        .select<MilestoneRow[]>('*'),
      db('sal_invoices')
        .withSchema(APP)
        .where({ source_contract_id: row.id })
        .orderBy('created_at', 'desc')
        .select<
          {
            id: string;
            invoice_no: string;
            status: string;
            billing_period: string | null;
          }[]
        >('id', 'invoice_no', 'status', 'billing_period'),
    ]);

    return {
      ...row,
      customer_name: customer?.legal_name_ar ?? '',
      milestones,
      invoices,
    };
  }
}
