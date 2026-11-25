import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  CreateCountryPackDto,
  CreateProviderDto,
  ListProvidersQueryDto,
  PhoneNormalizeDto,
  PublishPackDto,
  UpdateCountryPackDto,
  UpdateProviderDto,
} from './dto/geo.dto';
import type {
  BranchPackView,
  CountryPackRow,
  CountryPackVersionRow,
  PaymentMethodEntry,
  PaymentProviderRow,
  PhoneNormalized,
  ReadinessRow,
} from './geo.types';

const APP = 'app';

/* the columns an update may write (everything else is fixed by the key) */
const PATCHABLE: (keyof UpdateCountryPackDto)[] = [
  'name_ar',
  'name_en',
  'currency_code',
  'currency_decimals',
  'currency_symbol_ar',
  'currency_symbol_en',
  'default_locale',
  'timezone',
  'phone_dial_code',
  'phone_national_regex',
  'phone_example',
  'vat_enabled',
  'vat_standard_rate',
  'vat_name_ar',
  'vat_name_en',
  'tax_id_label_ar',
  'tax_id_label_en',
  'tax_id_regex',
  'date_format',
  'week_start',
  'weekend_days',
  'rtl',
  'e_invoicing_system',
  'document_labels',
  'payment_methods',
];

const JSON_COLUMNS = new Set([
  'weekend_days',
  'document_labels',
  'payment_methods',
]);

function validRegex(source: string): boolean {
  try {
    return new RegExp(source) instanceof RegExp;
  } catch {
    return false;
  }
}

/*
 * N8_MISC / GEO - country packs (currency, VAT, locale, phone format,
 * document labels, payment methods) with versions, the draft / published
 * state with a recorded legal review (BR-GEO-04/08), the readiness matrix
 * (FR-GEO-018) and the global payment provider registry.
 * Tax rates themselves stay owned by the TAX module and e-invoicing by EIN:
 * the pack carries the defaults a new branch of the country starts from.
 */
@Injectable()
export class GeoService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ packs ----------------------------- */

  async list(status?: 'draft' | 'published'): Promise<CountryPackRow[]> {
    const query = this.db()('geo_country_packs')
      .withSchema(APP)
      .orderBy('country_code');

    if (status) void query.where({ status });

    return query.select<CountryPackRow[]>('*');
  }

  async get(code: string): Promise<CountryPackRow> {
    const row = await this.db()('geo_country_packs')
      .withSchema(APP)
      .where({ country_code: code.toUpperCase() })
      .select<CountryPackRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_PACK_NOT_FOUND',
        message: `No country pack for ${code.toUpperCase()}.`,
      });
    }

    return row;
  }

  async create(
    dto: CreateCountryPackDto,
    userId: string,
  ): Promise<CountryPackRow> {
    if (!validRegex(dto.phone_national_regex)) {
      throw this.badRegex('phone_national_regex');
    }

    const exists = await this.db()('geo_country_packs')
      .withSchema(APP)
      .where({ country_code: dto.country_code })
      .select<{ country_code: string }[]>('country_code')
      .first();

    if (exists) {
      throw new ConflictException({
        code: 'GEO_PACK_EXISTS',
        message: `A pack for ${dto.country_code} already exists.`,
      });
    }

    await this.db()('geo_country_packs').withSchema(APP).insert({
      country_code: dto.country_code,
      name_ar: dto.name_ar,
      name_en: dto.name_en,
      status: 'draft',
      currency_code: dto.currency_code,
      currency_decimals: dto.currency_decimals,
      currency_symbol_ar: dto.currency_symbol_ar,
      currency_symbol_en: dto.currency_symbol_en,
      default_locale: dto.default_locale,
      timezone: dto.timezone,
      phone_dial_code: dto.phone_dial_code,
      phone_national_regex: dto.phone_national_regex,
      phone_example: dto.phone_example,
      vat_enabled: dto.vat_enabled,
      vat_standard_rate: dto.vat_standard_rate,
      updated_by: userId,
      updated_at: new Date(),
    });

    return this.get(dto.country_code);
  }

  /* an edit keeps the previous version in geo_country_pack_versions and bumps the version */
  async update(
    code: string,
    dto: UpdateCountryPackDto,
    userId: string,
  ): Promise<CountryPackRow> {
    if (
      dto.phone_national_regex !== undefined &&
      !validRegex(dto.phone_national_regex)
    ) {
      throw this.badRegex('phone_national_regex');
    }

    if (dto.tax_id_regex && !validRegex(dto.tax_id_regex))
      throw this.badRegex('tax_id_regex');

    await this.db().transaction(async (trx) => {
      const current = await trx('geo_country_packs')
        .withSchema(APP)
        .where({ country_code: code.toUpperCase() })
        .forUpdate()
        .select<CountryPackRow[]>('*')
        .first();

      if (!current) {
        throw new NotFoundException({
          code: 'GEO_PACK_NOT_FOUND',
          message: `No country pack for ${code.toUpperCase()}.`,
        });
      }

      const patch: Record<string, unknown> = {};

      for (const key of PATCHABLE) {
        const value = dto[key];

        if (value === undefined) continue;

        patch[key] = JSON_COLUMNS.has(key) ? JSON.stringify(value) : value;
      }

      if (Object.keys(patch).length === 0) return;

      const effective =
        dto.effective_from ?? new Date().toISOString().slice(0, 10);

      await trx('geo_country_pack_versions')
        .withSchema(APP)
        .insert({
          country_code: current.country_code,
          version: current.version,
          effective_from: current.effective_from,
          effective_to: effective,
          snapshot: JSON.stringify(current),
          changed_by: userId,
        });
      await trx('geo_country_packs')
        .withSchema(APP)
        .where({ country_code: current.country_code })
        .update({
          ...patch,
          version: current.version + 1,
          effective_from: effective,
          /* a changed pack must be reviewed again before it counts as ready */
          legal_review_status: 'pending',
          updated_by: userId,
          updated_at: new Date(),
        });
    });

    return this.get(code);
  }

  async publish(
    code: string,
    dto: PublishPackDto,
    userId: string,
  ): Promise<CountryPackRow> {
    const pack = await this.get(code);

    await this.db()('geo_country_packs')
      .withSchema(APP)
      .where({ country_code: pack.country_code })
      .update({
        status: 'published',
        legal_review_status: 'reviewed',
        legal_reviewed_by: userId,
        legal_reviewed_at: new Date(),
        legal_review_note: dto.legal_review_note,
        effective_from:
          pack.effective_from ?? new Date().toISOString().slice(0, 10),
        updated_by: userId,
        updated_at: new Date(),
      });

    return this.get(code);
  }

  async unpublish(code: string, userId: string): Promise<CountryPackRow> {
    const pack = await this.get(code);

    await this.db()('geo_country_packs')
      .withSchema(APP)
      .where({ country_code: pack.country_code })
      .update({ status: 'draft', updated_by: userId, updated_at: new Date() });

    return this.get(code);
  }

  async versions(code: string): Promise<CountryPackVersionRow[]> {
    const pack = await this.get(code);

    return this.db()('geo_country_pack_versions')
      .withSchema(APP)
      .where({ country_code: pack.country_code })
      .orderBy('version', 'desc')
      .select<CountryPackVersionRow[]>('*');
  }

  async forBranch(branchId: string): Promise<BranchPackView> {
    const branch = await this.db()('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ id: string; code: string; country_code: string | null }[]>(
        'id',
        'code',
        'country_code',
      )
      .first();

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    if (!branch.country_code) {
      return {
        branch_id: branch.id,
        branch_code: branch.code,
        country_code: null,
        pack: null,
        note: 'The branch has no country code.',
      };
    }

    const pack = await this.db()('geo_country_packs')
      .withSchema(APP)
      .where({ country_code: branch.country_code.toUpperCase() })
      .select<CountryPackRow[]>('*')
      .first();

    return {
      branch_id: branch.id,
      branch_code: branch.code,
      country_code: branch.country_code,
      pack: pack ?? null,
      note: pack
        ? pack.status === 'draft'
          ? 'The pack is still a draft (not legally reviewed).'
          : null
        : 'No pack for this country.',
    };
  }

  /* FR-GEO-018 - what is missing before a country can trade */
  async readiness(): Promise<ReadinessRow[]> {
    const result = await this.db().raw<{
      rows: {
        country_code: string;
        name_en: string;
        status: 'draft' | 'published';
        legal_review_status: 'pending' | 'reviewed';
        e_invoicing_system: string | null;
        branches: string;
        providers: string;
      }[];
    }>(
      `SELECT p.country_code, p.name_en, p.status, p.legal_review_status, p.e_invoicing_system,
              (SELECT count(*) FROM ${APP}.branches b WHERE upper(b.country_code) = p.country_code)::text AS branches,
              (SELECT count(*) FROM ${APP}.geo_payment_providers g
                WHERE g.is_enabled AND (jsonb_exists(g.countries, p.country_code) OR jsonb_array_length(g.countries) = 0))::text AS providers
         FROM ${APP}.geo_country_packs p
        ORDER BY p.country_code`,
    );

    return result.rows.map((row) => {
      const blockers: string[] = [];

      if (row.status !== 'published') blockers.push('PACK_DRAFT');
      if (row.legal_review_status !== 'reviewed')
        blockers.push('LEGAL_REVIEW_PENDING');
      if (Number(row.providers) === 0)
        blockers.push('NO_PAYMENT_PROVIDER_ENABLED');

      return {
        country_code: row.country_code,
        name_en: row.name_en,
        pack_status: row.status,
        legal_review_status: row.legal_review_status,
        branches: Number(row.branches),
        e_invoicing_system: row.e_invoicing_system,
        payment_providers_enabled: Number(row.providers),
        ready: blockers.length === 0,
        blockers,
      };
    });
  }

  async normalizePhone(dto: PhoneNormalizeDto): Promise<PhoneNormalized> {
    const pack = await this.get(dto.country_code);
    const dial = pack.phone_dial_code.replace('+', '');
    let digits = dto.phone.replace(/[\s\-().]/g, '');

    if (digits.startsWith('+')) digits = digits.slice(1);
    else if (digits.startsWith('00')) digits = digits.slice(2);

    if (digits.startsWith(dial)) digits = digits.slice(dial.length);
    else if (digits.startsWith('0')) digits = digits.slice(1);

    const valid =
      /^\d+$/.test(digits) &&
      new RegExp(pack.phone_national_regex).test(digits);

    return {
      country_code: pack.country_code,
      valid,
      e164: valid ? `+${dial}${digits}` : null,
      national: valid ? digits : null,
    };
  }

  /* ------------------- payment provider registry -------------------- */

  async providers(query: ListProvidersQueryDto): Promise<PaymentProviderRow[]> {
    const q = this.db()('geo_payment_providers')
      .withSchema(APP)
      .orderBy('sort_order')
      .orderBy('provider_code');

    if (query.enabled) void q.where({ is_enabled: query.enabled === 'true' });

    if (query.country_code) {
      void q.where((builder) => {
        void builder
          .whereRaw('jsonb_exists(countries, ?)', [
            query.country_code as string,
          ])
          .orWhereRaw('jsonb_array_length(countries) = 0');
      });
    }

    return q.select<PaymentProviderRow[]>('*');
  }

  async createProvider(
    dto: CreateProviderDto,
    userId: string,
  ): Promise<PaymentProviderRow> {
    const exists = await this.db()('geo_payment_providers')
      .withSchema(APP)
      .where({ provider_code: dto.provider_code })
      .select<{ provider_code: string }[]>('provider_code')
      .first();

    if (exists) {
      throw new ConflictException({
        code: 'GEO_PROVIDER_EXISTS',
        message: 'This provider code already exists.',
      });
    }

    await this.db()('geo_payment_providers')
      .withSchema(APP)
      .insert({
        provider_code: dto.provider_code,
        name_ar: dto.name_ar,
        name_en: dto.name_en,
        kind: dto.kind,
        countries: JSON.stringify(dto.countries ?? []),
        adapter_status: 'planned',
        is_enabled: false,
        updated_by: userId,
        updated_at: new Date(),
      });

    return this.provider(dto.provider_code);
  }

  async updateProvider(
    code: string,
    dto: UpdateProviderDto,
    userId: string,
  ): Promise<PaymentProviderRow> {
    const current = await this.provider(code);

    /* a provider without a built adapter cannot be switched on */
    if (dto.is_enabled === true && current.adapter_status !== 'built') {
      throw new UnprocessableEntityException({
        code: 'GEO_PROVIDER_ADAPTER_MISSING',
        message:
          'There is no adapter for this provider yet; it cannot be enabled.',
      });
    }

    const patch: Record<string, unknown> = {
      updated_by: userId,
      updated_at: new Date(),
    };

    if (dto.is_enabled !== undefined) patch.is_enabled = dto.is_enabled;
    if (dto.public_config !== undefined)
      patch.public_config = JSON.stringify(dto.public_config);
    if (dto.countries !== undefined) {
      patch.countries = JSON.stringify(dto.countries);
      patch.countries_verified = false;
    }
    if (dto.sort_order !== undefined) patch.sort_order = dto.sort_order;

    await this.db()('geo_payment_providers')
      .withSchema(APP)
      .where({ provider_code: code })
      .update(patch);

    return this.provider(code);
  }

  /* the methods a branch of this country offers: the pack list, each marked with its enabled providers */
  async methods(countryCode: string): Promise<{
    country_code: string;
    methods: (PaymentMethodEntry & { provider_codes: string[] })[];
  }> {
    const pack = await this.get(countryCode);
    const providers = await this.providers({
      country_code: pack.country_code,
      enabled: 'true',
    });

    return {
      country_code: pack.country_code,
      methods: pack.payment_methods.map((method) => ({
        ...method,
        provider_codes: providers
          .filter(
            (provider) =>
              provider.provider_code === method.code ||
              (provider.kind === 'card_gateway' && method.kind === 'card'),
          )
          .map((provider) => provider.provider_code),
      })),
    };
  }

  private async provider(code: string): Promise<PaymentProviderRow> {
    const row = await this.db()('geo_payment_providers')
      .withSchema(APP)
      .where({ provider_code: code })
      .select<PaymentProviderRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_PROVIDER_NOT_FOUND',
        message: 'Payment provider was not found in the registry.',
      });
    }

    return row;
  }

  private badRegex(field: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'GEO_REGEX_INVALID',
      message: `${field} is not a valid regular expression.`,
    });
  }
}
