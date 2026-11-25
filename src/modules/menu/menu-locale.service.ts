import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

const S = 'app';

/*
 * Frontend issue 0.1 / 0.2 (decisions 2026-10-20):
 * - the owner picks up to two menu languages (restaurant settings); the
 *   first one is required on every name. `names` keeps every language
 *   ever filled in; `name` = the first language (search, sorting).
 * - every branch shows prices in its own currency; base_price is in the
 *   restaurant currency, and an item needs a price in every other
 *   currency used by the branches (mandatory to be active).
 */
export interface MenuSettings {
  menu_languages: string[];
  primary_language: string;
  base_currency: string;
  /*
   * Currencies of the branches (archived branches excluded), base first.
   */
  currencies: string[];
  /*
   * The currencies that need their own price (all but the base).
   */
  extra_currencies: string[];
}

export type Translations = Record<string, string>;

export type CurrencyPriceInput = Record<string, number | null>;

const LANGUAGE = /^[a-z]{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

@Injectable()
export class MenuLocaleService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  async settings(db?: Knex | Knex.Transaction): Promise<MenuSettings> {
    const conn = db ?? this.knex;
    const profileRow: unknown = await conn('restaurant_profile')
      .withSchema(S)
      .select('menu_languages', 'currency_code')
      .first();
    const profile = profileRow as
      { menu_languages: string[] | null; currency_code: string } | undefined;
    const branchRows: unknown = await conn('branches')
      .withSchema(S)
      .distinct('currency_code')
      .whereNull('archived_at');

    const languages =
      profile?.menu_languages && profile.menu_languages.length > 0
        ? profile.menu_languages
        : ['ar'];
    const base = (profile?.currency_code ?? 'JOD').toUpperCase();
    const others = (branchRows as { currency_code: string }[])
      .map((row) => row.currency_code.toUpperCase())
      .filter((code) => code !== base);
    const extra = [...new Set(others)].sort();

    return {
      menu_languages: languages,
      primary_language: languages[0],
      base_currency: base,
      currencies: [base, ...extra],
      extra_currencies: extra,
    };
  }

  /*
   * Merge what was sent into the stored translations.
   * - `legacy`: the old single field (name / description) = first language.
   * - `sent`: { lang: text | null } — null or "" removes that language.
   * Returns undefined when neither was sent (no change).
   */
  mergeTranslations(
    settings: MenuSettings,
    current: Translations | null | undefined,
    legacy: string | null | undefined,
    sent: Record<string, unknown> | null | undefined,
    options: { field: string; required: boolean; maxLength: number },
  ): { map: Translations; primary: string | null } | undefined {
    if (legacy === undefined && (sent === undefined || sent === null)) {
      return undefined;
    }

    const languages = settings.menu_languages;
    const primary = settings.primary_language;
    const map: Translations = {};

    for (const [key, value] of Object.entries(current ?? {})) {
      if (typeof value === 'string' && value.trim() !== '') map[key] = value;
    }

    const put = (language: string, value: unknown): void => {
      if (value === null || value === undefined) {
        delete map[language];
        return;
      }

      if (typeof value !== 'string') {
        throw new UnprocessableEntityException({
          code: 'INVALID_TRANSLATION',
          message: `${options.field}.${language} must be text or null.`,
          field: options.field,
          language,
        });
      }

      const text = value.trim();

      if (text === '') {
        delete map[language];
        return;
      }

      if (text.length > options.maxLength) {
        throw new UnprocessableEntityException({
          code: 'TEXT_TOO_LONG',
          message: `${options.field}.${language} is longer than ${options.maxLength} characters.`,
          field: options.field,
          language,
          max_length: options.maxLength,
        });
      }

      map[language] = text;
    };

    if (legacy !== undefined) put(primary, legacy);

    for (const [language, value] of Object.entries(sent ?? {})) {
      if (!LANGUAGE.test(language) || !languages.includes(language)) {
        throw new UnprocessableEntityException({
          code: 'LANGUAGE_NOT_ENABLED',
          message: `Language "${language}" is not one of the menu languages.`,
          field: options.field,
          language,
          menu_languages: languages,
        });
      }

      put(language, value);
    }

    if (options.required && !map[primary]) {
      throw new UnprocessableEntityException({
        code: 'PRIMARY_NAME_REQUIRED',
        message: `${options.field} is required in the first menu language (${primary}).`,
        field: options.field,
        language: primary,
      });
    }

    return { map, primary: map[primary] ?? null };
  }

  /*
   * Currency prices sent with an item / combo, merged into the stored
   * ones. null removes one.
   */
  mergeCurrencyPrices(
    settings: MenuSettings,
    current: Record<string, string>,
    sent: Record<string, unknown> | null | undefined,
  ): Record<string, string> {
    const result: Record<string, string> = { ...current };

    for (const [rawCode, value] of Object.entries(sent ?? {})) {
      const code = rawCode.toUpperCase();

      if (!CURRENCY.test(code)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_CURRENCY',
          message: `"${rawCode}" is not a currency code.`,
        });
      }

      /*
       * Removing is always allowed (e.g. a currency no branch uses any
       * more).
       */
      if (value === null) {
        delete result[code];
        continue;
      }

      if (code === settings.base_currency) {
        throw new UnprocessableEntityException({
          code: 'USE_BASE_PRICE',
          message: `${code} is the restaurant currency; use base_price.`,
          currency_code: code,
        });
      }

      if (!settings.extra_currencies.includes(code)) {
        throw new UnprocessableEntityException({
          code: 'CURRENCY_NOT_USED',
          message: `No branch uses ${code}.`,
          currency_code: code,
          currencies: settings.currencies,
        });
      }

      if (value === null) {
        delete result[code];
        continue;
      }

      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > 10000000 ||
        new Decimal(value).decimalPlaces() > 4
      ) {
        throw new UnprocessableEntityException({
          code: 'INVALID_PRICE',
          message: `The ${code} price must be a number more than zero (4 decimals max).`,
          currency_code: code,
        });
      }

      result[code] = new Decimal(value).toFixed(4);
    }

    return result;
  }

  /*
   * 0.2 — an active, fixed-price item / combo needs a price in every
   * currency used by the branches.
   */
  assertCurrencyPricesComplete(
    settings: MenuSettings,
    prices: Record<string, string>,
  ): void {
    const missing = settings.extra_currencies.filter((code) => !prices[code]);

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'CURRENCY_PRICE_REQUIRED',
        message:
          'Add a price in every currency used by the branches (currency_prices).',
        missing_currencies: missing,
      });
    }
  }

  /*
   * After the owner changes the menu languages: the display name follows
   * the new first language when it was filled in.
   */
  static async syncPrimaryLanguage(
    db: Knex | Knex.Transaction,
    primary: string,
  ): Promise<void> {
    for (const table of [
      'mnu_categories',
      'mnu_items',
      'mnu_modifier_groups',
      'mnu_modifier_options',
      'mnu_combos',
      'mnu_combo_slots',
      'rcp_recipes',
    ]) {
      await db.raw(
        `UPDATE ${S}.${table}
         SET name = names->>?
         WHERE coalesce(names->>?, '') <> ''`,
        [primary, primary],
      );
    }

    for (const table of ['mnu_items', 'mnu_combos']) {
      await db.raw(`UPDATE ${S}.${table} SET description = descriptions->>?`, [
        primary,
      ]);
      await db.raw(`UPDATE ${S}.${table} SET badge_label = badge_labels->>?`, [
        primary,
      ]);
    }
  }

  /*
   * Names missing in the first language (shown as a warning after the
   * languages change).
   */
  async missingPrimaryNames(primary: string): Promise<Record<string, number>> {
    const result: Record<string, number> = {};

    for (const [key, table] of [
      ['categories', 'mnu_categories'],
      ['items', 'mnu_items'],
      ['modifier_groups', 'mnu_modifier_groups'],
      ['modifier_options', 'mnu_modifier_options'],
      ['combos', 'mnu_combos'],
      ['combo_slots', 'mnu_combo_slots'],
      ['recipes', 'rcp_recipes'],
    ]) {
      const rows: unknown = await this.knex
        .from(`${S}.${table}`)
        .whereRaw(`coalesce(names->>?, '') = ''`, [primary])
        .count('* as count');

      result[key] = Number((rows as { count: string }[])[0]?.count ?? 0);
    }

    return result;
  }
}
