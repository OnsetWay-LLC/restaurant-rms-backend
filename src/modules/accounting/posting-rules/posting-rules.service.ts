import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';

import type { MappingKey } from '../accounting.constants';
import type {
  JournalEntry,
  JournalEntryType,
  PostingLineInput,
} from '../journal-entries/journal-entries.types';
import { PostingService } from '../journal-entries/posting.service';
import { MappingsService } from '../mappings/mappings.service';
import { AccScopeService } from '../n7/n7-scope.service';
import { MAX_DECIMALS } from '../n7/n7.common';

import type {
  CreatePostingRuleDto,
  ListPostingRulesQueryDto,
  PreviewPostingRuleDto,
  RuleLineDto,
  UpdatePostingRuleDto,
} from './dto/posting-rules.dto';
import {
  RuleError,
  computeLines,
  conditionMatches,
  stableStringify,
  validateRule,
} from './posting-rules.calc';
import type { RuleShape } from './posting-rules.calc';
import { PostingRulesRepository } from './posting-rules.repository';
import type {
  ComputedLine,
  EventCatalogItem,
  PostingRule,
  PostingRuleLine,
  RuleCondition,
  RuleContext,
  RulePreview,
  ResolvedRuleLine,
} from './posting-rules.types';

const CONFIGURE = 'acc.posting-rules.configure';

/*
 * Event catalog shown by the rule builder. `wired` is false until the
 * posting flow of that event calls PostingRulesService.postByRule (see
 * NOTES.md). Without a matching active rule every flow keeps using its
 * fixed mapping keys (the fallback).
 */
export const EVENT_CATALOG: EventCatalogItem[] = [
  {
    event_key: 'pos.payment.card',
    label: 'POS card payment',
    amount_fields: ['sales', 'tip', 'tax', 'service_charge'],
    context_fields: ['has_tip', 'payment_method', 'order_type'],
    wired: false,
    fallback: 'card_clearing / sales_* / vat_payable / tips_payable',
  },
  {
    event_key: 'pos.payment.cash',
    label: 'POS cash payment',
    amount_fields: ['sales', 'tip', 'tax', 'service_charge'],
    context_fields: ['has_tip', 'order_type'],
    wired: false,
    fallback: 'cash_drawer / sales_* / vat_payable / tips_payable',
  },
  {
    event_key: 'sal.invoice',
    label: 'Credit sales invoice',
    amount_fields: ['net', 'service', 'tax', 'total'],
    context_fields: ['revenue_key'],
    wired: true,
    fallback: 'accounts_receivable / sales_* / service_charge / vat_payable',
  },
  {
    event_key: 'pur.invoice',
    label: 'Supplier (purchase) invoice',
    amount_fields: ['tax', 'variance', 'expense', 'total'],
    context_fields: ['variance_direction'],
    wired: true,
    fallback:
      'input_vat / inventory_adjustment / expense accounts / supplier account (use mapping key accounts_payable for the supplier line)',
  },
  {
    event_key: 'hr.payroll',
    label: 'Payroll run (single-branch restaurant)',
    amount_fields: [
      'expense',
      'social_security',
      'advances',
      'net',
      'penalty',
      'tips',
    ],
    context_fields: [],
    wired: true,
    fallback:
      'salaries_expense / social_security_payable / employee_advances / salaries_payable',
  },
  {
    event_key: 'cash_voucher.payment',
    label: 'Cash payment voucher',
    amount_fields: ['amount'],
    context_fields: ['payment_method', 'party_type'],
    wired: true,
    fallback: 'party account / cash_main',
  },
  {
    event_key: 'trf.transfer',
    label: 'Stock transfer between warehouses (one movement group)',
    amount_fields: ['value'],
    context_fields: ['leg', 'cross_book', 'item_class'],
    wired: true,
    fallback:
      'goods_in_transit / inventory_food|beverage|packaging per leg (value = the cost of the movement group); the rule decides the accounts, the posting engine still balances several books through the current accounts',
  },
  {
    event_key: 'cash_voucher.receipt',
    label: 'Cash receipt voucher',
    amount_fields: ['amount'],
    context_fields: ['payment_method', 'party_type'],
    wired: true,
    fallback: 'cash_main / party account',
  },
];

/* X1_REMAINING: one balanced set of lines whose accounts may sit in different books */
export interface RuleGroup {
  amounts: Record<string, string>;
  /* the book where a mapping key is resolved unless key_books names another */
  default_book_id: string;
  /* the book of the debit-side / credit-side lines (a key in key_books wins) */
  debit_book_id?: string;
  credit_book_id?: string;
  key_books?: Record<string, string>;
  /* the branch written on every line of the group (default: the book of the line) */
  line_branch_id?: string;
}

export interface PostByRuleGroupsInput {
  event_key: string;
  /* the book whose rules are looked up (a book rule beats an all-books rule) */
  rule_book_branch_id: string;
  entry_date: string;
  description?: string | null;
  source_module: string;
  source_event_id: string;
  context?: RuleContext;
  entry_type?: JournalEntryType;
  groups: RuleGroup[];
}

export interface PostByRuleInput {
  event_key: string;
  book_branch_id: string;
  entry_date: string;
  description?: string | null;
  source_module: string;
  source_event_id: string;
  amounts: Record<string, string>;
  context?: RuleContext;
  /* the branch written on each line (default: the book) */
  line_branch_id?: string;
  /* Z1_GLUE: entry type of the journal entry (default 'manual') */
  entry_type?: JournalEntryType;
  /* Z1_GLUE: mapping key -> account id decided by the flow (e.g. accounts_payable -> the supplier's own account) */
  account_overrides?: Record<string, string>;
}

function toLine(dto: RuleLineDto): PostingRuleLine {
  return {
    mapping_key: dto.mapping_key,
    account_id: dto.account_id,
    weight_pct: dto.weight_pct,
    amount_field: dto.amount_field,
    description: dto.description,
  };
}

/*
 * FR-ACC-005 - configurable posting rules layered over the fixed mapping
 * keys. A rule belongs to an event key and optionally to one book; it has
 * a condition (all fields must match), composite fields, and debit / credit
 * lines whose weights balance symbolically (BR-ACC-05).
 *
 * Selection (resolve): active rules of the event for the book (a book rule
 * beats an all-books rule), whose condition matches the context; the most
 * specific (more condition fields) wins, then the latest activated.
 * Activating a rule disables an older active rule of the same event, book
 * and identical condition (no two interpretations).
 */
@Injectable()
export class PostingRulesService {
  constructor(
    private readonly repository: PostingRulesRepository,
    private readonly scope: AccScopeService,
    private readonly mappings: MappingsService,
    private readonly posting: PostingService,
    private readonly auditLog: AuditLogService,
  ) {}

  catalog(): EventCatalogItem[] {
    return EVENT_CATALOG;
  }

  async list(
    query: ListPostingRulesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<PostingRule[]> {
    const books = await this.scope.readableBookIds(
      user,
      'acc.posting-rules.view',
    );

    return this.repository.list({
      book_ids: books,
      book_branch_id: query.book_branch_id,
      event_key: query.event_key,
      active: query.active === undefined ? undefined : query.active === 'true',
    });
  }

  async get(id: string, user: AuthenticatedUserContext): Promise<PostingRule> {
    const rule = await this.mustFind(id);

    if (rule.book_branch_id) {
      await this.scope.assertRead(
        user,
        'acc.posting-rules.view',
        rule.book_branch_id,
      );
    }

    return rule;
  }

  async create(
    dto: CreatePostingRuleDto,
    user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    await this.assertScope(user, dto.book_branch_id ?? null);

    const shape = this.shapeOf(dto);

    await this.assertValid(shape, dto.book_branch_id ?? null);

    const created = await this.repository.insert({
      book_branch_id: dto.book_branch_id ?? null,
      event_key: dto.event_key,
      name: dto.name.trim(),
      description: dto.description ?? null,
      condition_json: JSON.stringify(shape.condition_json),
      composite_fields: JSON.stringify(shape.composite_fields),
      debit_lines: JSON.stringify(shape.debit_lines),
      credit_lines: JSON.stringify(shape.credit_lines),
      created_by: user.claims.sub,
    });

    await this.audit(user, 'posting_rule.create', created);

    return dto.activate ? this.activate(created.id, user) : created;
  }

  async update(
    id: string,
    dto: UpdatePostingRuleDto,
    user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    const current = await this.mustFind(id);

    await this.assertScope(user, current.book_branch_id);

    const shape: RuleShape = {
      condition_json:
        (dto.condition_json as RuleCondition | undefined) ??
        current.condition_json,
      composite_fields: dto.composite_fields ?? current.composite_fields,
      debit_lines: dto.debit_lines
        ? dto.debit_lines.map(toLine)
        : current.debit_lines,
      credit_lines: dto.credit_lines
        ? dto.credit_lines.map(toLine)
        : current.credit_lines,
    };

    await this.assertValid(shape, current.book_branch_id);

    const updated = await this.repository.transaction(async (trx) => {
      const row = await this.repository.update(trx, id, {
        name: dto.name?.trim() ?? current.name,
        description: dto.description ?? current.description,
        condition_json: JSON.stringify(shape.condition_json),
        composite_fields: JSON.stringify(shape.composite_fields),
        debit_lines: JSON.stringify(shape.debit_lines),
        credit_lines: JSON.stringify(shape.credit_lines),
        version: current.version + 1,
        updated_at: new Date(),
        updated_by: user.claims.sub,
      });

      /* a changed condition of an active rule must not duplicate a peer */
      if (row.is_active) {
        await this.disableDuplicates(trx, row, user.claims.sub);
      }

      return row;
    });

    await this.audit(user, 'posting_rule.update', updated);

    return updated;
  }

  async activate(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    const current = await this.mustFind(id);

    await this.assertScope(user, current.book_branch_id);
    await this.assertValid(current, current.book_branch_id);

    const rule = await this.repository.transaction(async (trx) => {
      const locked = await this.repository.find(id, trx, true);

      if (!locked) throw this.notFound();

      const row = await this.repository.update(trx, id, {
        is_active: true,
        activated_at: new Date(),
        updated_at: new Date(),
        updated_by: user.claims.sub,
      });

      await this.disableDuplicates(trx, row, user.claims.sub);

      return row;
    });

    await this.audit(user, 'posting_rule.activate', rule);

    return rule;
  }

  async deactivate(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<PostingRule> {
    const current = await this.mustFind(id);

    await this.assertScope(user, current.book_branch_id);

    const rule = await this.repository.transaction((trx) =>
      this.repository.update(trx, id, {
        is_active: false,
        updated_at: new Date(),
        updated_by: user.claims.sub,
      }),
    );

    await this.audit(user, 'posting_rule.deactivate', rule);

    return rule;
  }

  async preview(
    dto: PreviewPostingRuleDto,
    user: AuthenticatedUserContext,
  ): Promise<RulePreview | { rule_id: null; message: string }> {
    await this.scope.assertRead(
      user,
      'acc.posting-rules.view',
      dto.book_branch_id,
    );

    return this.repository.transaction(async (trx) => {
      let rule: PostingRule | null = null;

      if (dto.rule_id) {
        rule = (await this.repository.find(dto.rule_id, trx)) ?? null;
      } else if (dto.event_key) {
        rule = await this.resolve(
          trx,
          dto.event_key,
          dto.book_branch_id,
          dto.context ?? {},
        );
      }

      if (!rule) {
        return {
          rule_id: null,
          message: 'No rule applies: the fixed mapping keys are used.',
        };
      }

      return this.render(trx, rule, dto.book_branch_id, dto.amounts);
    });
  }

  /* --------------------------- used by the posting flows --------------------------- */

  /*
   * The rule that applies to an event, or null (= use the fixed mapping
   * keys). Does not write anything.
   */
  async resolve(
    trx: Knex,
    eventKey: string,
    bookBranchId: string,
    context: RuleContext,
  ): Promise<PostingRule | null> {
    const candidates = (
      await this.repository.activeFor(trx, eventKey, bookBranchId)
    ).filter((rule) => conditionMatches(rule.condition_json, context));

    candidates.sort((a, b) => {
      const own =
        Number(b.book_branch_id !== null) - Number(a.book_branch_id !== null);

      if (own !== 0) return own;

      const specific =
        Object.keys(b.condition_json).length -
        Object.keys(a.condition_json).length;

      if (specific !== 0) return specific;

      return (
        (b.activated_at?.getTime() ?? 0) - (a.activated_at?.getTime() ?? 0)
      );
    });

    return candidates[0] ?? null;
  }

  /*
   * Posts the entry of an event through the matching rule. Returns null when
   * no rule matches, so the caller continues with its fixed-key posting:
   *
   *   const entry = (await rules.postByRule(trx, input, userId)) ?? (await legacy());
   *
   * Idempotent through PostingService (source_module + source_event_id).
   */
  async postByRule(
    trx: Knex.Transaction,
    input: PostByRuleInput,
    actorUserId: string | null,
  ): Promise<JournalEntry | null> {
    const rule = await this.resolve(
      trx,
      input.event_key,
      input.book_branch_id,
      input.context ?? {},
    );

    if (!rule) return null;

    const rendered = await this.render(
      trx,
      rule,
      input.book_branch_id,
      input.amounts,
      input.account_overrides,
    );
    const branchId = input.line_branch_id ?? input.book_branch_id;
    const lines: PostingLineInput[] = rendered.lines.map((line) => ({
      account_id: line.account_id,
      branch_id: branchId,
      debit: line.side === 'debit' ? line.amount : undefined,
      credit: line.side === 'credit' ? line.amount : undefined,
      description: line.description,
    }));

    return this.posting.postEntry(
      trx,
      {
        entry_date: input.entry_date,
        entry_type: input.entry_type ?? 'manual',
        description:
          input.description ?? `${rule.name} (rule v${rule.version})`,
        source_module: input.source_module,
        source_event_id: input.source_event_id,
        amounts_in: 'branch_currency',
        lines,
      },
      actorUserId,
    );
  }

  /*
   * X1_REMAINING: the multi-book twin of postByRule. Each group carries its
   * own amounts and says in which book each mapping key is resolved (payroll
   * of several branches, a stock transfer between two books ...). The rule is
   * chosen once; every group is rendered with it; ONE entry is posted and
   * PostingService splits it per book and balances the books through the
   * current accounts, exactly as for the fixed lines. A rule line with a fixed
   * account_id of another book cannot be applied to a group of a different
   * book: POSTING_RULE_MULTI_BOOK_ACCOUNT (the flow then uses its fixed keys).
   */
  async postByRuleGroups(
    trx: Knex.Transaction,
    input: PostByRuleGroupsInput,
    actorUserId: string | null,
  ): Promise<JournalEntry | null> {
    const rule = await this.resolve(
      trx,
      input.event_key,
      input.rule_book_branch_id,
      input.context ?? {},
    );

    if (!rule) return null;

    const lines: PostingLineInput[] = [];

    for (const group of input.groups) {
      let computed: ComputedLine[];

      try {
        computed = computeLines(rule, group.amounts);
      } catch (error) {
        throw this.toHttp(error);
      }

      for (const item of computed) {
        const key = item.line.mapping_key;
        const bookId =
          (key ? group.key_books?.[key] : undefined) ??
          (item.side === 'debit'
            ? group.debit_book_id
            : group.credit_book_id) ??
          group.default_book_id;

        if (item.line.account_id && bookId !== input.rule_book_branch_id) {
          throw new UnprocessableEntityException({
            code: 'POSTING_RULE_MULTI_BOOK_ACCOUNT',
            message:
              'A rule line with a fixed account cannot be used for a line of another book.',
          });
        }

        const accountId =
          item.line.account_id ??
          (await this.mappings.resolveAccountId(
            key as MappingKey,
            bookId,
            trx,
          ));

        lines.push({
          account_id: accountId,
          branch_id: group.line_branch_id ?? bookId,
          debit: item.side === 'debit' ? item.amount : undefined,
          credit: item.side === 'credit' ? item.amount : undefined,
          description: item.line.description,
        });
      }
    }

    if (lines.length < 2) return null;

    return this.posting.postEntry(
      trx,
      {
        entry_date: input.entry_date,
        entry_type: input.entry_type ?? 'manual',
        description:
          input.description ?? `${rule.name} (rule v${rule.version})`,
        source_module: input.source_module,
        source_event_id: input.source_event_id,
        amounts_in: 'branch_currency',
        lines,
      },
      actorUserId,
    );
  }

  /* ------------------------------- helpers ------------------------------- */

  private async render(
    trx: Knex.Transaction,
    rule: PostingRule,
    bookBranchId: string,
    amounts: Record<string, string>,
    accountOverrides?: Record<string, string>,
  ): Promise<RulePreview> {
    let computed: ComputedLine[];

    try {
      computed = computeLines(rule, amounts);
    } catch (error) {
      throw this.toHttp(error);
    }

    const lines: ResolvedRuleLine[] = [];

    for (const item of computed) {
      const overridden = item.line.mapping_key
        ? accountOverrides?.[item.line.mapping_key]
        : undefined;
      const accountId =
        item.line.account_id ??
        overridden ??
        (await this.mappings.resolveAccountId(
          item.line.mapping_key as MappingKey,
          bookBranchId,
          trx,
        ));

      lines.push({
        side: item.side,
        account_id: accountId,
        mapping_key: item.line.mapping_key ?? null,
        amount: item.amount,
        description: item.line.description ?? null,
      });
    }

    const sum = (side: 'debit' | 'credit'): string =>
      lines
        .filter((line) => line.side === side)
        .reduce((total, line) => total.plus(line.amount), new Decimal(0))
        .toFixed(MAX_DECIMALS);

    return {
      rule_id: rule.id,
      rule_name: rule.name,
      lines,
      total_debit: sum('debit'),
      total_credit: sum('credit'),
    };
  }

  private shapeOf(dto: CreatePostingRuleDto): RuleShape {
    return {
      condition_json: (dto.condition_json ?? {}) as RuleCondition,
      composite_fields: dto.composite_fields ?? {},
      debit_lines: dto.debit_lines.map(toLine),
      credit_lines: dto.credit_lines.map(toLine),
    };
  }

  private async assertValid(
    shape: RuleShape,
    bookBranchId: string | null,
  ): Promise<void> {
    try {
      validateRule(shape);
    } catch (error) {
      throw this.toHttp(error);
    }

    const ids = [...shape.debit_lines, ...shape.credit_lines]
      .map((line) => line.account_id)
      .filter((value): value is string => typeof value === 'string');

    if (ids.length === 0) return;

    if (!bookBranchId) {
      throw new UnprocessableEntityException({
        code: 'POSTING_RULE_ACCOUNT_NEEDS_BOOK',
        message:
          'A rule for all books can only use mapping keys; choose a book to use fixed accounts.',
      });
    }

    const rows = await this.repository.accountsInBook(ids);

    for (const id of ids) {
      const row = rows.find((item) => item.id === id);

      if (
        !row ||
        row.book_branch_id !== bookBranchId ||
        !row.is_active ||
        !row.is_postable
      ) {
        throw new UnprocessableEntityException({
          code: 'POSTING_RULE_BAD_ACCOUNT',
          message:
            'Every fixed account must be an active leaf account of the rule book.',
          account_id: id,
        });
      }
    }
  }

  /* BR: two active rules with the same event, book and condition -> the older one is disabled */
  private async disableDuplicates(
    trx: Knex.Transaction,
    rule: PostingRule,
    userId: string,
  ): Promise<void> {
    const key = stableStringify(rule.condition_json);

    for (const peer of await this.repository.activePeers(trx, rule)) {
      if (stableStringify(peer.condition_json) === key) {
        await this.repository.update(trx, peer.id, {
          is_active: false,
          updated_at: new Date(),
          updated_by: userId,
        });
        await this.auditLog.record(
          {
            module: 'ACC',
            action: 'posting_rule.auto_disabled',
            entityType: 'posting_rule',
            entityId: peer.id,
            actorUserId: userId,
            details: { replaced_by: rule.id },
          },
          trx,
        );
      }
    }
  }

  private async assertScope(
    user: AuthenticatedUserContext,
    bookBranchId: string | null,
  ): Promise<void> {
    if (bookBranchId) {
      await this.scope.assertWrite(user, CONFIGURE, bookBranchId);

      return;
    }

    if (!this.scope.isRestaurantWide(user, CONFIGURE)) {
      throw new ForbiddenException({
        code: 'POSTING_RULE_SCOPE',
        message: 'A rule for all books needs a restaurant-wide role.',
      });
    }
  }

  private async mustFind(id: string): Promise<PostingRule> {
    const rule = await this.repository.find(id);

    if (!rule) throw this.notFound();

    return rule;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'POSTING_RULE_NOT_FOUND',
      message: 'Posting rule was not found.',
    });
  }

  private toHttp(error: unknown): Error {
    if (error instanceof RuleError) {
      return new UnprocessableEntityException({
        code: error.code,
        message: error.message,
        ...error.extra,
      });
    }

    return error instanceof Error ? error : new Error(String(error));
  }

  private async audit(
    user: AuthenticatedUserContext,
    action: string,
    rule: PostingRule,
  ): Promise<void> {
    await this.auditLog.record({
      module: 'ACC',
      action,
      entityType: 'posting_rule',
      entityId: rule.id,
      actorUserId: user.claims.sub,
      branchId: rule.book_branch_id,
      after: {
        event_key: rule.event_key,
        name: rule.name,
        is_active: rule.is_active,
        version: rule.version,
      },
    });
  }
}
