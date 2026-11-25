import {
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { GlueSettingsService } from '../../glue/glue-settings.service';
import type { JournalEntry } from '../journal-entries/journal-entries.types';

import { PostingRulesService } from './posting-rules.service';
import type {
  PostByRuleGroupsInput,
  PostByRuleInput,
} from './posting-rules.service';

/*
 * Z1_GLUE: the door the posting flows use to try the configurable posting
 * rules (FR-ACC-005) before their fixed mapping keys:
 *
 *   const entry = (await this.rulePosting.tryPost(trx, input, userId)) ?? (await legacyPost(...));
 *
 * Returns null (= the flow continues with its fixed keys) when the switch
 * glue_settings.posting_rules_enabled is OFF, when no active rule matches, or
 * when the matching rule cannot be applied to these amounts (a POSTING_RULE_*
 * error: logged, never blocks the business document). Every other error
 * (closed period, bad account ...) is thrown as usual. Idempotent through
 * PostingService (source_module + source_event_id).
 */
@Injectable()
export class RulePostingService {
  private readonly logger = new Logger(RulePostingService.name);

  constructor(
    private readonly rules: PostingRulesService,
    private readonly settings: GlueSettingsService,
  ) {}

  async tryPost(
    trx: Knex.Transaction,
    input: PostByRuleInput,
    actorUserId: string | null,
  ): Promise<JournalEntry | null> {
    const settings = await this.settings.get();

    if (!settings.posting_rules_enabled) return null;

    return this.guarded(input.event_key, () =>
      this.rules.postByRule(trx, input, actorUserId),
    );
  }

  /*
   * X1_REMAINING: the same door for flows whose lines sit in SEVERAL books
   * (payroll of several branches, a stock transfer between two books). Same
   * rules: null = the flow continues with its fixed keys.
   */
  async tryPostGroups(
    trx: Knex.Transaction,
    input: PostByRuleGroupsInput,
    actorUserId: string | null,
  ): Promise<JournalEntry | null> {
    const settings = await this.settings.get();

    if (!settings.posting_rules_enabled) return null;

    return this.guarded(input.event_key, () =>
      this.rules.postByRuleGroups(trx, input, actorUserId),
    );
  }

  private async guarded(
    eventKey: string,
    run: () => Promise<JournalEntry | null>,
  ): Promise<JournalEntry | null> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof UnprocessableEntityException) {
        const body = error.getResponse();
        const code =
          typeof body === 'object' && 'code' in body ? String(body.code) : '';

        if (code.startsWith('POSTING_RULE')) {
          this.logger.warn(
            `Rule for ${eventKey} was skipped (${code}); the fixed mapping keys are used.`,
          );

          return null;
        }
      }

      throw error;
    }
  }
}
