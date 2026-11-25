import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DocumentNumberingService } from '../document-numbering/document-numbering.service';

import { GlueSettingsService } from './glue-settings.service';
import { isIsoDay } from './glue.constants';

/*
 * Z1_GLUE: the one door the issuing modules use to take a document number.
 * With the switch glue_settings.numbering_central ON (default) the number
 * comes from DocumentNumberingService (prefix / digits / reset of the
 * numbering settings, gapless, inside the caller's transaction); with it OFF
 * the module's own counter is used exactly as before (the `legacy` callback).
 * The central generator also raises the module's old counter, so switching
 * back never repeats a number.
 */
@Injectable()
export class NumberingGlueService {
  constructor(
    private readonly settings: GlueSettingsService,
    private readonly numbering: DocumentNumberingService,
  ) {}

  async issue(
    trx: Knex.Transaction,
    docType: string,
    date: string | null | undefined,
    legacy: () => Promise<string>,
  ): Promise<string> {
    const settings = await this.settings.get();

    if (!settings.numbering_central) return legacy();

    const day = isIsoDay(date?.slice(0, 10))
      ? date.slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    const issued = await this.numbering.next(trx, docType, day);

    return issued.number;
  }
}
