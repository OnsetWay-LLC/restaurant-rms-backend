import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { MappingKey } from '../../accounting/accounting.constants';
import type {
  JournalEntryType,
  PostingLineInput,
} from '../../accounting/journal-entries/journal-entries.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { RulePostingService } from '../../accounting/posting-rules/rule-posting.service';

import { unprocessable } from './sal-errors';
import { s4 } from './sal-money';

export interface LedgerLine {
  key: MappingKey;
  side: 'debit' | 'credit';
  amount: Decimal;
  description: string;
}

export interface LedgerEntry {
  entryDate: string;
  entryType: JournalEntryType;
  description: string;
  /* unique per business event: makes the posting idempotent (BR-ACC-06) */
  sourceEventId: string;
  branchId: string;
  lines: LedgerLine[];
  /* Z1_GLUE: the posting-rule event to try before the fixed lines (switch posting_rules_enabled) */
  rule?: {
    eventKey: string;
    amounts: Record<string, string>;
    context?: Record<string, string | number | boolean | null>;
  };
}

/*
 * The single door from SAL to the accounting engine. Every document posts
 * in the branch's own book through MappingsService / PostingService, inside
 * the caller's transaction. Lines of zero are dropped.
 */
@Injectable()
export class SalLedgerService {
  constructor(
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly rulePosting: RulePostingService,
  ) {}

  async post(
    trx: Knex.Transaction,
    entry: LedgerEntry,
    userId: string | null,
  ): Promise<string> {
    const lines = entry.lines.filter((line) => line.amount.gt(0));

    if (lines.length < 2) {
      throw unprocessable(
        'SAL_NOTHING_TO_POST',
        'The document has no amount to post.',
      );
    }

    if (entry.rule) {
      const byRule = await this.rulePosting.tryPost(
        trx,
        {
          event_key: entry.rule.eventKey,
          book_branch_id: entry.branchId,
          entry_date: entry.entryDate,
          entry_type: entry.entryType,
          description: entry.description,
          source_module: 'sal',
          source_event_id: entry.sourceEventId,
          amounts: entry.rule.amounts,
          context: entry.rule.context,
        },
        userId,
      );

      if (byRule) return byRule.id;
    }

    const built: PostingLineInput[] = [];

    for (const line of lines) {
      const accountId = await this.mappings.resolveAccountId(
        line.key,
        entry.branchId,
        trx,
      );

      built.push({
        account_id: accountId,
        branch_id: entry.branchId,
        debit: line.side === 'debit' ? s4(line.amount) : undefined,
        credit: line.side === 'credit' ? s4(line.amount) : undefined,
        description: line.description,
      });
    }

    const posted = await this.posting.postEntry(
      trx,
      {
        entry_date: entry.entryDate,
        entry_type: entry.entryType,
        description: entry.description,
        source_module: 'sal',
        source_event_id: entry.sourceEventId,
        amounts_in: 'branch_currency',
        lines: built,
      },
      userId,
    );

    return posted.id;
  }
}
